"""Market data access (Yahoo Finance via yfinance) with SQLite caching and an offline demo mode."""
import datetime as dt
import hashlib
import logging
import math
import os
import re
import time

import numpy as np
import pandas as pd

from . import db
from . import indicators as ind
from .universe import CORE_FUNDS, MACRO, country_of, currency_guess, name_of, region_of

log = logging.getLogger("clearyield.data")

DEMO = os.getenv("CLEARYIELD_DEMO", "0") == "1"
TTL = {"history": 15 * 60, "info": 6 * 3600, "news": 30 * 60, "fin": 24 * 3600, "fx": 3600}
PERIOD_DAYS = {"1mo": 21, "3mo": 63, "6mo": 126, "ytd": None, "1y": 252, "2y": 504, "5y": 1260}


class DataError(Exception):
    pass


# Yahoo's free access refuses a computer that asks too much at once ("Too Many Requests. Rate limited."). yfinance
# often only logs it, so the log is watched: after a refusal, big batches pause instead of asking hundreds more times.
RATE_PAUSE = 120  # seconds a refusal pauses big batches
_limited = {"until": 0.0}


class _RateLimitWatch(logging.Handler):
    def emit(self, record):
        try:
            text = record.getMessage()
        except Exception:
            return
        if "Too Many Requests" in text or "Rate limited" in text:
            _limited["until"] = time.time() + RATE_PAUSE


for _name in ("yfinance", "clearyield.data"):
    logging.getLogger(_name).addHandler(_RateLimitWatch())


def rate_limited_for():
    """Seconds left of the pause after Yahoo last refused for asking too much; 0 when there's none."""
    return max(0.0, _limited["until"] - time.time())


# What's currently being served from old data because Yahoo failed
_stale, _stale_fx = set(), set()


def is_stale(ticker):
    return ticker in _stale


def is_stale_fx(currency):
    return MINOR_UNITS.get(currency, (currency,))[0] in _stale_fx


def _yf():
    import yfinance as yf
    return yf


def _num(v):
    try:
        f = float(v)
        return None if math.isnan(f) or math.isinf(f) else f
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- history
def _df_to(df, fmt="%Y-%m-%d"):
    return {"index": [d.strftime(fmt) for d in df.index],
            **{c: [None if pd.isna(v) else float(v) for v in df[c]] for c in df.columns}}


def _df_from(obj):
    idx = pd.to_datetime(obj.pop("index"))
    return pd.DataFrame(obj, index=idx).astype(float)


_SYMBOL = re.compile(r"[A-Za-z0-9^=.\-&]{1,24}")


# After Yahoo fails for a key, the next RETRY_AFTER_FAIL seconds use what's known rather than asking again: during an
# outage every page load used to wait on each failing call (yfinance waits 10 s) one after another
RETRY_AFTER_FAIL = 120
_failed_at = {}


def _failing(key):
    return time.time() - _failed_at.get(key, 0) < RETRY_AFTER_FAIL


def _failed(key):
    _failed_at[key] = time.time()
    if len(_failed_at) > 5000:
        _failed_at.clear()


def history(ticker, period="5y"):
    """Daily OHLCV. Fetches 5y once (cached) and slices shorter periods from it."""
    if not _SYMBOL.fullmatch(ticker or ""):  # a sentence or stray text: never sent to Yahoo as a symbol
        raise DataError(f"'{ticker[:60]}' isn't a ticker symbol. Search by company name, or ask the Screener a question.")
    fetch_period = "max" if period in ("max", "10y") else "5y"
    key = f"hist:{ticker}:{fetch_period}"
    cached = db.cache_get(key, TTL["history"])
    if cached is None and _failing(key) and (stale := db.cache_get_stale(key)) is not None:
        _stale.add(ticker)
        return slice_period(_df_from(stale), period)
    if cached is None:
        try:
            df = _demo_history(ticker) if DEMO else _with_recent_sessions(ticker, _fetch_history(ticker, fetch_period))
            db.cache_set(key, _df_to(df))
            _stale.discard(ticker)
        except DataError:
            _failed(key)
            stale = db.cache_get_stale(key)
            if stale is None:
                raise
            df = _df_from(stale)
            _stale.add(ticker)
    else:
        df = _df_from(cached)
        _stale.discard(ticker)
    return slice_period(df, period)


RECENT_DAYS = 7  # how far back a missing session is looked for


def missing_sessions(ticker, index, today=None):
    """Trading days in the past week, up to yesterday, with no daily bar. Yahoo's daily series sometimes lags a day
    or two, or skips one, for European listings (VWCE.DE once had no bar for a Wednesday and stopped at Tuesday on
    the Thursday), while its intraday candles are up to date. A holiday shows up here too; that only costs a look."""
    if ticker.endswith("-USD") or ticker.startswith("^") or ticker.endswith("=X"):
        return []  # coins trade every day and indexes and currencies aren't held; their daily series keep up
    today = today or dt.date.today()
    open_days = {6, 0, 1, 2, 3} if ticker.endswith(SUN_THU) else {0, 1, 2, 3, 4}
    have = {d.date() for d in index[-2 * RECENT_DAYS:]}
    if not have:
        return []
    days = [today - dt.timedelta(days=n) for n in range(1, RECENT_DAYS + 1)]
    return [d for d in days if d.weekday() in open_days and d not in have and d > min(have)]


def sessions_from_intraday(intra, daily, today=None):
    """Daily bars made from intraday candles for the recent days the daily series lacks (today's included, so far):
    open of the first candle, highest high, lowest low, close of the last, volume summed."""
    today = today or dt.date.today()
    have = set(daily.index.date)
    start = today - dt.timedelta(days=RECENT_DAYS)
    rows = {}
    for day, g in intra.groupby(intra.index.date):
        if day in have or day < start or day > today or g.empty:
            continue
        rows[pd.Timestamp(day)] = {"Open": g["Open"].iloc[0], "High": g["High"].max(), "Low": g["Low"].min(),
                                   "Close": g["Close"].iloc[-1], "Volume": g["Volume"].sum()}
    if not rows:
        return daily
    return pd.concat([daily, pd.DataFrame.from_dict(rows, orient="index")]).sort_index()


def _with_recent_sessions(ticker, df, today=None):
    """The daily series with any recent trading day it lacks filled in from intraday candles (missing_sessions)."""
    if not missing_sessions(ticker, df.index, today):
        return df
    try:
        intra = _fetch_intraday(ticker, INTRADAY["5d"])
    except DataError:
        return df  # no intraday either: the daily series as it is
    filled = sessions_from_intraday(intra, df, today)
    if len(filled) > len(df):
        log.info("%s: %d recent day(s) filled in from intraday prices", ticker, len(filled) - len(df))
        filled = _official_close(ticker, filled, df, intra, today)
    return filled


def _official_close(ticker, filled, daily, intra, today=None):
    """The last 15-minute candle misses the closing auction (ASML.AS: 1,277.00 from the candles, 1,272.20 official),
    so the latest session built from candles takes Yahoo's own figure: the previous close once today's session has
    started, the last price before it has (and for today's, the price so far). Only a figure within CLOSE_FIT of the
    candles' is used, so a quote from another day can't replace it."""
    today = today or dt.date.today()
    built = [d for d in filled.index if d not in daily.index]
    if not built:
        return filled
    day = max(built)
    if any(d > day for d in daily.index if d.date() < today):
        return filled  # a later session is already in the daily series: Yahoo's previous close isn't this day's
    try:
        fi = _yf().Ticker(ticker).fast_info
        last, prev = fi.get("lastPrice") or fi.get("last_price"), fi.get("previousClose") or fi.get("previous_close")
    except Exception as e:  # the candles' close stands
        log.info("%s: no official close (%s)", ticker, e)
        return filled
    started = any(d == today for d in intra.index.date)
    official = last if day.date() == today or not started else prev if day.date() < today else None
    close = filled.at[day, "Close"]
    if not official or not close or abs(official / close - 1) > CLOSE_FIT:
        return filled
    filled = filled.copy()
    filled.at[day, "Close"] = float(official)
    filled.at[day, "High"] = max(filled.at[day, "High"], float(official))
    filled.at[day, "Low"] = min(filled.at[day, "Low"], float(official))
    return filled


CLOSE_FIT = 0.05


def _fetch_history(ticker, period):
    try:
        df = _yf().Ticker(ticker).history(period=period, interval="1d", auto_adjust=True)
    except Exception as e:  # network or parsing errors: the detail goes to the log, a plain sentence to the page
        log.warning("prices failed for %s: %s", ticker, e)
        raise DataError(f"Yahoo didn't return prices for {ticker}. Check the symbol, or try again in a minute.")
    if df is None or df.empty:
        raise DataError(f"No price data for '{ticker}'. Check the Yahoo Finance symbol (e.g. QNBK.QA, SAP.DE, BTC-USD).")
    df = df[["Open", "High", "Low", "Close", "Volume"]].copy()
    idx = pd.to_datetime(df.index)
    if idx.tz is not None:
        idx = idx.tz_localize(None)
    df.index = idx.normalize()
    df = df[~df.index.duplicated(keep="last")].dropna(subset=["Close"])
    return repair_glitches(df)


GLITCH = 3.0  # a single day this many times away from the day before, with the next day back within GLITCH_BACK of it
GLITCH_BACK = 1.3


def repair_glitches(df):
    """Yahoo's series sometimes carry one day in the wrong unit (SBK.JO at 228.8 between days near 23,000; Kuwaiti
    banks at a thousandth): a fall of 99% and back, which made a one-year drawdown -99% and the risk score 0. Such a
    day (more than GLITCH times away from the day before, the day after back within GLITCH_BACK of it) takes the day
    before's close. A real crash doesn't reverse in a day like that."""
    if len(df) < 3:
        return df
    c = df["Close"]
    prev, nxt = c.shift(1), c.shift(-1)
    jump = (c / prev).where(c / prev >= 1, prev / c)
    back = (nxt / prev).where(nxt / prev >= 1, prev / nxt)
    bad = (jump > GLITCH) & (back < GLITCH_BACK)
    if bad.any():
        df = df.copy()
        for col in ("Open", "High", "Low", "Close"):
            if col in df:
                df.loc[bad, col] = prev[bad]
        log.info("repaired %d day(s) Yahoo had in the wrong unit", int(bad.sum()))
    return df


def slice_period(df, period):
    if period in ("max", "10y") or df.empty:
        return df
    if period == "ytd":
        start = pd.Timestamp(dt.date.today().year, 1, 1)
        out = df[df.index >= start]
        return out if len(out) > 1 else df.iloc[-5:]
    return ind.window(df, PERIOD_DAYS.get(period, 252))


# Markets whose trading week runs Sunday to Thursday. The UAE moved to Monday to Friday in 2022.
SUN_THU = (".SR", ".QA", ".KW", ".BH", ".OM")


def weekly(view, lines, ticker=""):
    """One candle per week, built from the daily ones and dated by the week's first trading day. The indicator
    lines keep their daily meaning (SMA 50 is still 50 days) and take each week's last daily value. Weeks run Monday
    to Sunday, or Friday to Thursday where trading runs Sunday to Thursday, so a Sunday opens its week there."""
    days = pd.Series(view.index, index=view.index)
    week = view.index.to_period("W-THU" if ticker.endswith(SUN_THU) else "W")
    g = view.groupby(week)
    first, last = days.groupby(week).first(), days.groupby(week).last()
    candles = pd.DataFrame({"Open": g["Open"].first(), "High": g["High"].max(), "Low": g["Low"].min(),
                            "Close": g["Close"].last(), "Volume": g["Volume"].sum()})
    candles.index = pd.DatetimeIndex(first.values)
    lines = lines.loc[last.values]
    lines.index = candles.index
    return candles, lines


# Ranges drawn with candles from within the day: range -> candle size. Yahoo keeps these for recent days only.
INTRADAY = {"1d": "5m", "5d": "15m"}


def intraday(ticker, period):
    """The latest session (1D) or the last five (5D), in the exchange's own clock."""
    interval = INTRADAY[period]
    key = f"intra:{ticker}:{interval}"
    cached = db.cache_get(key, 5 * 60)
    if cached is None:
        try:
            df = _demo_intraday(ticker, interval) if DEMO else _fetch_intraday(ticker, interval)
            db.cache_set(key, _df_to(df, "%Y-%m-%dT%H:%M"))
        except DataError:
            cached = db.cache_get_stale(key)
            if cached is None:
                raise
            df = _df_from(cached)
    else:
        df = _df_from(cached)
    if period == "1d" and df.index.hour.nunique() == 24:  # trades around the clock, like crypto: the last 24 hours
        return df[df.index > df.index[-1] - pd.Timedelta(hours=24)]
    sessions = sorted(set(df.index.normalize()))[-(1 if period == "1d" else 5):]
    return df[df.index.normalize().isin(sessions)]


def _fetch_intraday(ticker, interval):
    try:
        df = _yf().Ticker(ticker).history(period="5d", interval=interval, auto_adjust=True)
    except Exception as e:
        raise DataError(f"Could not download intraday prices for {ticker}: {e}")
    if df is None or df.empty:
        raise DataError(f"Yahoo has no intraday prices for {ticker}.")
    df = df[["Open", "High", "Low", "Close", "Volume"]].dropna(subset=["Close"]).copy()
    idx = pd.to_datetime(df.index)
    df.index = idx.tz_localize(None) if idx.tz is not None else idx  # drops the zone, keeps the exchange's wall-clock time
    return df[~df.index.duplicated(keep="last")]


# ---------------------------------------------------------------- info / fundamentals
INFO_KEYS = [
    "longName", "shortName", "sector", "industry", "currency", "quoteType",
    "marketCap", "trailingPE", "forwardPE", "priceToBook", "enterpriseToEbitda", "freeCashflow",
    "totalRevenue", "profitMargins", "operatingMargins",
    "returnOnEquity", "debtToEquity", "currentRatio", "revenueGrowth", "earningsGrowth",
    "dividendYield", "payoutRatio", "beta", "sharesOutstanding", "fiftyTwoWeekHigh", "fiftyTwoWeekLow",
    "targetMeanPrice", "recommendationKey", "numberOfAnalystOpinions", "longBusinessSummary",
    "trailingEps", "forwardEps", "totalCash", "totalDebt", "financialCurrency",
    "impliedSharesOutstanding", "ebitda", "earningsTimestampStart", "exDividendDate", "netExpenseRatio",
    "currentPrice", "regularMarketPrice", "netIncomeToCommon",
    "website",  # for the company's site icon (logos.py)
]

# Quote currencies priced in a fraction of the main unit: (main currency, units per main unit)
MINOR_UNITS = {"GBp": ("GBP", 100.0), "GBX": ("GBP", 100.0), "ZAc": ("ZAR", 100.0), "ILA": ("ILS", 100.0), "KWF": ("KWD", 1000.0)}


def main_unit(currency):
    """The currency a payment is made in: pounds for a stock quoted in pence, dinars for one quoted in fils."""
    return MINOR_UNITS.get(currency, (currency,))[0]


# Yahoo gives these a currency, but they're a yield in percent (4.1 means 4.1%), not a price
YIELD_INDEXES = ("^TNX", "^TYX", "^FVX", "^IRX")


def price_unit(ticker, quote_type):
    """How a price should read: "%" for a yield, "points" for an index, None for a price in its currency."""
    if ticker in YIELD_INDEXES:
        return "%"
    return "points" if quote_type == "INDEX" or ticker.startswith("^") else None


def info(ticker):
    out = _info(ticker)
    return {**out, "priceUnit": price_unit(ticker, out.get("quoteType"))}


def _info(ticker):
    key = f"info:v13:{ticker}"  # bump when the stored fields change, so old entries are refetched
    cached = db.cache_get(key, TTL["info"])
    if cached is not None:
        return cached
    if DEMO:
        out = _demo_info(ticker)
    else:
        raw = {}
        if _failing(key) and (stale := db.cache_get_stale(key)):
            return stale
        try:
            raw = _yf().Ticker(ticker).info or {}
        except Exception as e:
            log.warning("info failed for %s: %s", ticker, e)
        # Yahoo answers a rate limit or an unknown quote with an almost empty dict. Caching that
        # would blank the fundamentals for hours, so fall back to old data and retry next time.
        if not any(raw.get(k) is not None for k in INFO_KEYS):
            _failed(key)
            return db.cache_get_stale(key) or _normalize_info(ticker, {k: None for k in INFO_KEYS})
        out = {k: raw.get(k) for k in INFO_KEYS}
        out = _normalize_info(ticker, out)
        paid_yield(ticker, out)
        if out["statementFx"] is None:
            return out  # retry next time rather than keeping the gap for hours
    db.cache_set(key, out)
    return out


def _normalize_info(ticker, d):
    for k, v in list(d.items()):
        if isinstance(v, (int, float)):
            d[k] = _num(v)
    # yfinance reports dividendYield in percent at every size (0.08 means 0.08%)
    dy = d.get("dividendYield")
    if dy is not None:
        d["dividendYield"] = dy / 100
    if d.get("netExpenseRatio") is not None:  # also a percentage
        d["netExpenseRatio"] /= 100
    # debtToEquity is reported as a percentage (150 => 1.5x)
    de = d.get("debtToEquity")
    if de is not None:
        d["debtToEquity"] = de / 100
    d["name"] = d.get("longName") or d.get("shortName") or name_of(ticker)
    d["currency"] = d.get("currency") or currency_guess(ticker)
    d["financialCurrency"] = d.get("financialCurrency") or MINOR_UNITS.get(d["currency"], (d["currency"],))[0]
    d["statementFx"] = statement_fx(d)
    if d["statementFx"] != 1.0:
        d["enterpriseToEbitda"] = _ev_to_ebitda(d)
        d["priceToBook"] = _price_to_book(ticker, d)
    check_earnings(ticker, d)
    qt = d.get("quoteType") or ("CRYPTOCURRENCY" if ticker.endswith("-USD") else "EQUITY")
    d["quoteType"] = qt
    d["assetClass"] = asset_class(qt)
    d["region"] = region_of(ticker, qt)
    d["country"] = country_of(ticker) if d["assetClass"] == "Stocks" else None  # where it's listed; funds and coins have none here
    d["ticker"] = ticker
    return d


FORWARD_FIT = 3.0       # forward EPS within this many times the trailing EPS (either way) counts as the same basis
FORWARD_PE_RANGE = (3.0, 300.0)  # outside it, a forward P/E that can't be checked against the earnings is left out
SPLIT_LOOKBACK_DAYS = 730  # Yahoo has kept analysts' forward EPS on the old share count for over a year after a split
TRAILING_FIT = 1.33     # after a recent split, trailing EPS more than a third away from net income / shares is restated


def check_earnings(ticker, d, splits_of=None):
    """Yahoo's forward EPS (and so its forward P/E) is sometimes on another basis than the price: still on the share
    count before a recent split (Tokio Marine after its 15-for-1 split of September 2026 read 1.2x instead of about
    18x; Tokyo Electron, Nippon Steel), or in the statements' currency while the price is in the listing's (Elbit's
    dollars against shekels, 263x instead of about 81x). Each reading is tried against the company's trailing EPS,
    and the one that fits is used, with `forwardNote` saying how; when none fits and the forward P/E is outside
    FORWARD_PE_RANGE, it's left out rather than shown wrong (KDDI's 1,270x, Samsung's 2.5x with no EPS to check).
    After a recent split, the trailing EPS gets the same check against net income / shares. Changes `d` in place."""
    import datetime as _dt
    divisor = MINOR_UNITS.get(d.get("currency"), (None, 1.0))[1]
    price = d.get("currentPrice") or d.get("regularMarketPrice")
    price = price / divisor if price else None  # in the main unit (pounds, shekels), as EPS is
    fe, te, fpe = d.get("forwardEps"), d.get("trailingEps"), d.get("forwardPE")
    fx = d.get("statementFx") or 1.0
    try:
        recent = [(when, r) for when, r in (splits_of or splits)(ticker)
                  if r and r > 1 and (_dt.date.today() - _dt.date.fromisoformat(when[:10])).days <= SPLIT_LOOKBACK_DAYS]
    except Exception:
        recent = []
    notes = []
    # Trailing EPS after a recent split: net income over today's shares is on today's basis
    ni, sh = d.get("netIncomeToCommon"), d.get("sharesOutstanding")
    if recent and price and ni and sh and ni > 0 and te and te > 0:
        actual = ni / sh * fx
        if not 1 / TRAILING_FIT <= te / actual <= TRAILING_FIT:
            d["trailingEps"], d["trailingPE"] = actual, price / actual
            notes.append(f"Yahoo's trailing EPS ({te:,.2f}) didn't fit the latest net income over today's shares after the "
                         f"{recent[-1][1]:g}-for-1 split of {recent[-1][0][:10]}, so {actual:,.2f} is used")
            te = actual
    if fe is None or not price:
        if fpe is not None and not FORWARD_PE_RANGE[0] <= fpe <= FORWARD_PE_RANGE[1]:
            d["forwardPE"] = None
            notes.append(f"Yahoo's forward P/E ({fpe:,.1f}x) came without the earnings to check it and is outside "
                         f"{FORWARD_PE_RANGE[0]:g}x-{FORWARD_PE_RANGE[1]:g}x, so it's left out")
        d["forwardNote"] = "; ".join(notes) or None
        return d
    readings = [(1.0, None)]
    total = 1.0
    for when, r in reversed(recent):  # the latest split, then it with the one before, ...
        total *= r
        readings.append((1 / total, f"restated for the {total:g}-for-1 split{'s' if total != r else ''} since {when[:10]}"))
    if fx != 1.0:
        readings.append((fx, f"converted from {d.get('financialCurrency')}, the statements' currency, to the price's"))
    chosen = None
    if te and te > 0 and fe > 0:
        for factor, why in readings:
            if 1 / FORWARD_FIT <= fe * factor / te <= FORWARD_FIT:
                chosen = (factor, why)
                break
    if chosen and chosen[1]:
        new = fe * chosen[0]
        d["forwardEps"], d["forwardPE"] = new, price / new
        notes.append(f"Yahoo's forward EPS ({fe:,.2f}) was on another basis: {chosen[1]}, it is {new:,.2f}, a forward P/E of {price / new:,.1f}x")
    elif not chosen:
        implied = price / fe if fe > 0 else None
        shown = fpe if fpe is not None else implied
        if shown is not None and not FORWARD_PE_RANGE[0] <= shown <= FORWARD_PE_RANGE[1]:
            d["forwardPE"], d["forwardEps"] = None, None
            notes.append(f"Yahoo's forward P/E ({shown:,.1f}x) doesn't fit the company's own earnings (forward EPS {fe:,.2f} against "
                         f"trailing {te:,.2f}), so it's left out" if te else f"Yahoo's forward P/E ({shown:,.1f}x) is outside "
                         f"{FORWARD_PE_RANGE[0]:g}x-{FORWARD_PE_RANGE[1]:g}x and can't be checked, so it's left out")
    d["forwardNote"] = "; ".join(notes) or None
    return d


def _ev_to_ebitda(d):
    """EV/EBITDA with everything in the quote currency. Yahoo's own figure mixes currencies when the listing and
    the statements differ, so it can't be used then. Its P/E and forward EPS are already converted."""
    fx, mc, debt, cash, ebitda = d["statementFx"], d.get("marketCap"), d.get("totalDebt"), d.get("totalCash"), d.get("ebitda")
    if not fx or not mc or debt is None or cash is None or not ebitda or ebitda <= 0:
        return None
    return (mc + (debt - cash) * fx) / (ebitda * fx)


def _price_to_book(ticker, d):
    """Market cap over balance-sheet equity in one currency. Yahoo's book value per share is in the statement currency
    for some listings and the quote currency for others, so its ratio can't be trusted when the two differ."""
    fx, mc = d["statementFx"], d.get("marketCap")
    if DEMO or not fx or not mc:
        return None
    listing = _yf().Ticker(ticker)
    for sheet_name in ("quarterly_balance_sheet", "balance_sheet"):  # the latest quarter, or else the latest year
        try:
            values = getattr(listing, sheet_name).loc["Stockholders Equity"].dropna()
            equity = float(values.sort_index().iloc[-1])
        except Exception:
            continue
        return mc / (equity * fx) if equity > 0 else None
    log.warning("no balance sheet for %s", ticker)
    return None


def statement_fx(d):
    """Main quote-currency units per 1 unit of the currency the financial statements are in."""
    quote = MINOR_UNITS.get(d["currency"], (d["currency"],))[0]
    if d["financialCurrency"] == quote:
        return 1.0
    try:
        return fx_rate(d["financialCurrency"], "USD") / fx_rate(quote, "USD")
    except DataError as e:
        log.warning("%s: %s", d.get("ticker"), e)
        return None  # figures from the statements can't be compared with the price right now


def asset_class(quote_type):
    return {"EQUITY": "Stocks", "ETF": "ETFs", "MUTUALFUND": "ETFs", "CRYPTOCURRENCY": "Crypto"}.get(quote_type, "Other")


def balance(ticker):
    """The latest annual balance sheet's debt, equity, current assets and current liabilities (statement currency), for
    the ratios Yahoo leaves empty (insights.fill_from_statements). {} when there is none. Asked only for the few stocks
    that need it, so it adds little to Yahoo's load."""
    key = f"bal:{ticker}"
    cached = db.cache_get(key, TTL["fin"])
    if cached is not None:
        return cached
    if DEMO:
        return {}
    names = {"totalDebt": "Total Debt", "equity": "Stockholders Equity", "currentAssets": "Current Assets", "currentLiabilities": "Current Liabilities"}
    try:
        bs = _yf().Ticker(ticker).balance_sheet
        if bs is None or bs.empty:
            raise ValueError("no balance sheet")
        latest = max(c for c in bs.columns if bs[c].notna().any())
        out = {"year": str(pd.Timestamp(latest).year), **{k: _num(bs.at[n, latest]) if n in bs.index else None for k, n in names.items()}}
    except Exception as e:
        log.info("no balance sheet for %s: %s", ticker, e)
        out = db.cache_get_stale(key) or {}
        if not out:  # as with the other statements: retry within the hour, since a rate limit looks the same
            db.cache_set(key, {}, ts=time.time() - TTL["fin"] + 3600)
        return out
    db.cache_set(key, out)
    return out


STATEMENT_ROWS = {  # what the score research rebuilds past scores from (scorecheck.py), by Yahoo's row names
    "income_stmt": {"revenue": ("Total Revenue", "Operating Revenue"), "operatingIncome": ("Operating Income",),
                    "netIncome": ("Net Income", "Net Income Common Stockholders"), "eps": ("Diluted EPS", "Basic EPS"),
                    "ebitda": ("EBITDA", "Normalized EBITDA"), "grossProfit": ("Gross Profit",)},
    "balance_sheet": {"equity": ("Stockholders Equity", "Common Stock Equity"), "totalDebt": ("Total Debt",),
                      "cash": ("Cash And Cash Equivalents", "Cash Cash Equivalents And Short Term Investments"),
                      "currentAssets": ("Current Assets",), "currentLiabilities": ("Current Liabilities",),
                      "shares": ("Ordinary Shares Number",), "totalAssets": ("Total Assets",)},  # not "Share Issued": it counts treasury shares
    "cashflow": {"fcf": ("Free Cash Flow",)},
}
STATEMENTS_TTL = 14 * 24 * 3600  # annual figures change once a year


def statements(ticker):
    """Every annual statement Yahoo keeps (usually four years), oldest first: one record per fiscal year end with the
    rows in STATEMENT_ROWS, in the statement currency. [] when there are none. Kept 14 days."""
    key = f"stmts:v2:{ticker}"
    cached = db.cache_get(key, STATEMENTS_TTL)
    if cached is not None:
        return cached
    if DEMO:
        return _demo_statements(ticker)
    years = {}
    try:
        t = _yf().Ticker(ticker)
        for sheet, rows in STATEMENT_ROWS.items():
            df = getattr(t, sheet)
            if df is None or df.empty:
                continue
            for col in df.columns:
                end = pd.Timestamp(col).date().isoformat()
                for name, options in rows.items():
                    found = next((o for o in options if o in df.index), None)
                    v = _num(df.at[found, col]) if found else None
                    if v is not None:
                        years.setdefault(end, {"end": end})[name] = v
    except Exception as e:
        log.info("no statements for %s: %s", ticker, e)
        return db.cache_get_stale(key) or []
    out = [years[k] for k in sorted(years) if len(years[k]) > 3]  # Yahoo pads with an old year that's nearly empty
    if not out:  # as with the other statements: a rate limit looks the same, so retry within the hour
        old = db.cache_get_stale(key)
        if old:
            return old
        db.cache_set(key, out, ts=time.time() - STATEMENTS_TTL + 3600)
        return out
    db.cache_set(key, out)
    return out


RESEARCH_PRICES_TTL = 3 * 24 * 3600  # the score research reads hundreds of stocks; a few days' old prices don't change it


def long_closes(ticker):
    """Yahoo's full history of adjusted closes (dividends and splits), for the score research's ten years. Kept three
    days, apart from the 15-minute price cache the pages use, so a research run doesn't download 400 histories."""
    key = f"long:v1:{ticker}"
    cached = db.cache_get(key, RESEARCH_PRICES_TTL)
    if cached is None:
        if DEMO:
            return _demo_history(ticker)["Close"]
        try:
            df = _fetch_history(ticker, "max")
            cached = {"index": [d.strftime("%Y-%m-%d") for d in df.index], "close": [float(v) for v in df["Close"]]}
            db.cache_set(key, cached)
        except DataError:
            cached = db.cache_get_stale(key)
            if cached is None:
                raise
    return pd.Series(cached["close"], index=pd.to_datetime(cached["index"]))


def plain_closes(ticker):
    """Five years of closes adjusted for splits but not for dividends: the price as it was quoted that day, which a
    past market value needs (adjusted closes take later dividends out of earlier prices). Kept a day."""
    key = f"plain:v1:{ticker}"
    cached = db.cache_get(key, RESEARCH_PRICES_TTL)
    if cached is None:
        if DEMO:
            return _demo_history(ticker)["Close"]
        try:
            df = _yf().Ticker(ticker).history(period="5y", interval="1d", auto_adjust=False)
            if df is None or df.empty:
                raise ValueError("no prices")
            idx = pd.to_datetime(df.index)
            s = pd.Series(df["Close"].to_numpy(), index=(idx.tz_localize(None) if idx.tz is not None else idx).normalize()).dropna()
            s = s[~s.index.duplicated(keep="last")]
            cached = {"index": [d.strftime("%Y-%m-%d") for d in s.index], "close": [float(v) for v in s]}
            db.cache_set(key, cached)
        except Exception as e:
            log.info("no plain closes for %s: %s", ticker, e)
            cached = db.cache_get_stale(key)
            if cached is None:
                raise DataError(f"No unadjusted prices for {ticker}.")
    return pd.Series(cached["close"], index=pd.to_datetime(cached["index"]))


def _demo_statements(ticker):
    """Four synthetic fiscal years, consistent with the demo company's size, so the research runs offline."""
    if ticker.endswith("-USD") or ticker in _etfs() or ticker in MACRO:
        return []
    rng = np.random.default_rng(_seed(ticker) + 5)
    rev, out = rng.uniform(5e9, 3e11), []
    shares = rng.uniform(2e8, 5e9)
    shares = _demo_info(ticker).get("sharesOutstanding") or shares  # the demo company's own count, so its market value fits
    for i in range(4):
        rev *= 1 + rng.uniform(-0.05, 0.2)
        margin = rng.uniform(-0.03, 0.3)
        ni = rev * margin
        equity = rev * rng.uniform(0.3, 1.5)
        out.append({"end": f"{dt.date.today().year - 4 + i}-12-31", "revenue": rev, "operatingIncome": rev * (margin + 0.05), "netIncome": ni,
                    "eps": ni / shares, "ebitda": rev * (margin + 0.12), "equity": equity, "totalDebt": equity * rng.uniform(0, 1.5),
                    "cash": rev * rng.uniform(0.02, 0.3), "currentAssets": rev * rng.uniform(0.2, 0.6), "currentLiabilities": rev * rng.uniform(0.15, 0.5),
                    "shares": shares, "fcf": rev * rng.uniform(-0.02, 0.2), "grossProfit": rev * rng.uniform(0.15, 0.6),
                    "totalAssets": equity * rng.uniform(1.5, 4)})
    return out


def financials(ticker):
    """Annual revenue / net income / free cash flow, oldest first."""
    key = f"fin:{ticker}"
    cached = db.cache_get(key, TTL["fin"])
    if cached is not None:
        return cached
    if DEMO:
        out = _demo_financials(ticker)
    else:
        out = []
        try:
            t = _yf().Ticker(ticker)
            inc, cf = t.income_stmt, t.cashflow

            def row(df, *names):
                if df is None or df.empty:
                    return {}
                for n in names:
                    if n in df.index:
                        return {c: _num(v) for c, v in df.loc[n].items()}
                return {}

            rev = row(inc, "Total Revenue", "Operating Revenue")
            ni = row(inc, "Net Income", "Net Income Common Stockholders")
            fcf = row(cf, "Free Cash Flow")
            cols = sorted(set(rev) | set(ni) | set(fcf))
            for c in cols:
                # Yahoo often adds an extra old year with every value empty
                if any(x.get(c) is not None for x in (rev, ni, fcf)):
                    out.append({"year": str(pd.Timestamp(c).year), "revenue": rev.get(c), "netIncome": ni.get(c), "fcf": fcf.get(c)})
        except Exception as e:
            log.warning("financials failed for %s: %s", ticker, e)
            return db.cache_get_stale(key) or []
        if not out:  # funds have none, but Yahoo also answers a rate limit this way: keep what's known, and retry within the hour
            old = db.cache_get_stale(key)
            if old:
                return old
            db.cache_set(key, out, ts=time.time() - TTL["fin"] + 3600)
            return out
    db.cache_set(key, out)
    return out


def earnings_record(ticker):
    """Reported against expected earnings per share in recent quarters, newest first."""
    key = f"earn:{ticker}"
    cached = db.cache_get(key, TTL["fin"])
    if cached is not None:
        return cached
    if DEMO:
        return _demo_earnings(ticker)
    try:
        hist = _yf().Ticker(ticker).earnings_history
        out = [{"quarter": pd.Timestamp(q).strftime("%Y-%m-%d"), "actual": _num(r["epsActual"]), "estimate": _num(r["epsEstimate"]), "surprise": _num(r["surprisePercent"])}
               for q, r in hist.iterrows()][::-1] if hist is not None and not hist.empty else []
    except Exception as e:  # Yahoo has none for funds, and answers with an error
        log.info("no earnings history for %s: %s", ticker, e)
        out = []
    if not out:  # none, or a failure: keep what's known, and ask again within the hour
        old = db.cache_get_stale(key)
        if old:
            return old
    db.cache_set(key, out, ts=None if out else time.time() - TTL["fin"] + 3600)
    return out


FUND_SECTORS = {"realestate": "Real Estate", "consumer_cyclical": "Consumer Cyclical", "basic_materials": "Basic Materials",
                "consumer_defensive": "Consumer Defensive", "technology": "Technology", "communication_services": "Communication Services",
                "financial_services": "Financial Services", "utilities": "Utilities", "industrials": "Industrials", "energy": "Energy", "healthcare": "Healthcare"}


def splits(ticker):
    """[(date, ratio)], oldest first: 10.0 for a 10-for-1 split, 0.1 for a 1-for-10 reverse split. Yahoo's prices are
    already adjusted for these, so trades recorded before a split have to be restated to match them."""
    if DEMO:
        return []
    key = f"splits:{ticker}"
    cached = db.cache_get(key, 24 * 3600)
    if cached is not None:
        return [tuple(x) for x in cached]
    try:
        raw = _yf().Ticker(ticker).splits
        out = [(pd.Timestamp(d).strftime("%Y-%m-%d"), float(r)) for d, r in raw.items() if r and float(r) > 0 and float(r) != 1.0]
    except Exception as e:
        log.warning("splits failed for %s: %s", ticker, e)
        stale = db.cache_get_stale(key)
        return [tuple(x) for x in stale] if stale else []  # not cached, so it's asked again next time
    stale = db.cache_get_stale(key)
    if not out and stale:
        # yfinance answers a failed call with an empty list, not an error: known splits are kept (losing them would
        # leave lots bought before a split unrestated), and Yahoo is asked again in an hour
        db.cache_set(key, stale, ts=time.time() - 23 * 3600)
        return [tuple(x) for x in stale]
    db.cache_set(key, out)
    return out


YIELD_GAP = 0.25  # paid over the year and Yahoo's figure further apart than this (relative) are both shown


def paid_yield(ticker, d):
    """The dividend yield as what was actually paid over the past year over today's price, both in the quote unit.
    Yahoo's figure annualises the latest payment, which understates a company paying unevenly (NBK.KW: 4.0% against
    6.7% paid, two half-year payments; HSBA.L 2.5% against 4.4%), and its own trailing fields are in the wrong unit for
    pence and fils. Yahoo's stays as dividendYieldYahoo; where Yahoo lists no payments, or none this year while it
    still gives a yield (a new payer), its figure is kept and says so."""
    yahoo = d.get("dividendYield")
    d["dividendYieldYahoo"] = yahoo
    d.pop("dividendNote", None)
    if ticker.endswith(("-USD", "=X")) or ticker.startswith("^"):
        return d
    price = d.get("currentPrice") or d.get("regularMarketPrice")
    paid = dividends_past_year(ticker)
    if paid is None or not price or price <= 0:
        return d
    if paid == 0:
        if yahoo:
            d["dividendNote"] = f"No dividend paid in the past year; Yahoo's {yahoo * 100:.2f}% is its latest payment annualised."
        return d
    mine = paid / price
    d["dividendYield"] = mine
    if yahoo and abs(mine / yahoo - 1) > YIELD_GAP:
        d["dividendNote"] = (f"Paid over the past year: {mine * 100:.2f}% of today's price. Yahoo's {yahoo * 100:.2f}% annualises only the "
                             "latest payment, so they differ for a company paying unevenly or after a special dividend.")
    return d


def dividends_past_year(ticker):
    """Dividends per share paid in the past 365 days, in the quote currency, or None if Yahoo didn't answer.
    What was actually paid: 0 for a fund that reinvests (accumulates) its income, and right for a payer that Yahoo
    gives no yield for. Yahoo's dividends are split-adjusted, like its prices."""
    if DEMO:
        return None
    paid = dividend_payments(ticker)
    if paid is None:
        return None
    since = (pd.Timestamp.today().normalize() - pd.Timedelta(days=365)).strftime("%Y-%m-%d")
    return sum(v for d, v in paid if d > since)


def dividend_payments(ticker):
    """Every dividend per share Yahoo lists, [(date, amount)] oldest first, in the quote currency and split-adjusted,
    or None if Yahoo didn't answer. Cached a day."""
    if DEMO:
        return _demo_dividends(ticker)
    key = f"divs:{ticker}"
    cached = db.cache_get(key, 24 * 3600)
    if cached is None:
        try:
            raw = _yf().Ticker(ticker).dividends
            idx = pd.to_datetime(raw.index)
            idx = idx.tz_localize(None) if idx.tz is not None else idx
            cached = [[d.strftime("%Y-%m-%d"), float(v)] for d, v in zip(idx, raw) if v and float(v) > 0]
        except Exception as e:
            log.warning("dividends failed for %s: %s", ticker, e)
            cached = db.cache_get_stale(key)
            if cached is None:
                return None  # not cached, so it's asked again next time
        else:
            stale = db.cache_get_stale(key)
            if not cached and stale:  # an empty answer from a failed call never replaces known payments (asked again in an hour)
                cached = stale
                db.cache_set(key, cached, ts=time.time() - 23 * 3600)
            else:
                db.cache_set(key, cached)
    return [(d, v) for d, v in cached]


def analysts(ticker):
    """What analysts say, as Yahoo reports it: price targets (low, mean, median, high) and how many rate the stock
    strong buy, buy, hold, sell or strong sell, now and a month ago. None when Yahoo has none (funds, coins, small
    companies). Cached a day."""
    if DEMO:
        return _demo_analysts(ticker)
    key = f"analysts:{ticker}"
    cached = db.cache_get(key, 24 * 3600)
    if cached is not None:
        return cached or None
    try:
        t = _yf().Ticker(ticker)
        targets = {k: _num(v) for k, v in (t.analyst_price_targets or {}).items() if k in ("low", "mean", "median", "high")}
        summary = t.recommendations_summary
        rows = summary.to_dict("records") if summary is not None and not summary.empty else []
        counts = lambda period: next(({k: int(r.get(k) or 0) for k in ("strongBuy", "buy", "hold", "sell", "strongSell")} for r in rows if r.get("period") == period), None)
        out = {"targets": {k: v for k, v in targets.items() if v is not None}, "ratings": counts("0m"), "ratingsMonthAgo": counts("-1m")}
    except Exception as e:
        log.warning("analysts failed for %s: %s", ticker, e)
        return db.cache_get_stale(key) or None
    out = out if (out["targets"] or out["ratings"]) else {}
    db.cache_set(key, out, ts=None if out else time.time() - 24 * 3600 + 3600)  # nothing is kept an hour, in case it was a rate limit
    return out or None


# Insider trades by what they are. Yahoo's own "purchases" count share awards and option exercises as buying, which
# is pay, not a decision to buy: Apple's insiders showed 11 "purchases" and no buy at a market price. Only a trade at a
# price on the market counts as buying or selling; awards, exercises, gifts, conversions and buy-backs are other.
_BUY = re.compile(r"^\s*(purchase at price|acquisition in the public market)", re.I)
_SELL = re.compile(r"^\s*(sale at price|disposition in the public market)", re.I)


def insider_kind(text):
    """'buy', 'sell' or 'other' (awards, option exercises, gifts, conversions, buy-backs, blank)."""
    return "buy" if _BUY.match(text or "") else "sell" if _SELL.match(text or "") else "other"


def ownership(ticker):
    """Who owns the company and what its insiders did, as Yahoo reports it: the share held by insiders and by
    institutions, the largest institutions and funds with their latest change, and insider trades of the past year,
    each with its kind. None when Yahoo has nothing (funds, coins, and many companies outside North America).
    Cached a day; nothing found is kept an hour, since a rate limit looks the same."""
    if DEMO:
        return _demo_ownership(ticker)
    key = f"own:v3:{ticker}"
    cached = db.cache_get(key, 24 * 3600)
    if cached is not None:
        return cached or None
    try:
        t = _yf().Ticker(ticker)
        major = t.major_holders
        held = {} if major is None or major.empty else {k: _num(v) for k, v in major["Value"].items()}
        holders = lambda df: [] if df is None or df.empty else [
            {"holder": str(r["Holder"]), "pct": _num(r.get("pctHeld")), "shares": _num(r.get("Shares")), "change": _num(r.get("pctChange")),
             "reported": pd.Timestamp(r["Date Reported"]).strftime("%Y-%m-%d") if pd.notna(r.get("Date Reported")) else None}
            for r in df.to_dict("records")]
        institutions, funds = holders(t.institutional_holders), holders(t.mutualfund_holders)
        # A split between two reports looks like buying (a 15-for-1 read as +1,418%): no change is better than a false one
        recent = [d for d, _ in splits(ticker)]
        for h in institutions + funds:
            if h["reported"] and any(abs((pd.Timestamp(d) - pd.Timestamp(h["reported"])).days) <= 200 for d in recent):
                h["change"] = h["pct"] = None  # the share too: old shares over new ones gave a fund 10% of a company it holds 0.7% of
        trades = t.insider_transactions
        year_ago = pd.Timestamp.today().normalize() - pd.DateOffset(years=1)
        insiders = [] if trades is None or trades.empty else [
            {"date": pd.Timestamp(r["Start Date"]).strftime("%Y-%m-%d"), "insider": str(r.get("Insider") or "").title(),
             "position": str(r.get("Position") or ""), "kind": insider_kind(r.get("Text")), "shares": _num(r.get("Shares")),
             "value": _num(r.get("Value")), "text": str(r.get("Text") or "")}
            for r in trades.to_dict("records") if pd.notna(r.get("Start Date")) and pd.Timestamp(r["Start Date"]) >= year_ago]
        out = {"insiderPct": held.get("insidersPercentHeld"), "institutionPct": held.get("institutionsPercentHeld"),
               "institutionCount": held.get("institutionsCount"), "institutions": institutions, "funds": funds,
               "insiders": sorted(insiders, key=lambda x: x["date"], reverse=True)}
    except Exception as e:
        log.warning("ownership failed for %s: %s", ticker, e)
        return db.cache_get_stale(key) or None
    empty = not (out["insiders"] or out["institutions"] or out["funds"] or out["insiderPct"] is not None or out["institutionPct"] is not None)
    out = {} if empty else out
    db.cache_set(key, out, ts=None if out else time.time() - 24 * 3600 + 3600)
    return out or None


def dividend_factor(ticker):
    """Yahoo's dividend-adjusted price over the plain price, by date (1.0 today, lower before each dividend), or None.
    Multiplying a price paid on a date by it puts that price on the same footing as the adjusted prices the app uses,
    so a return measured from it includes the dividends since, like the benchmark's."""
    if DEMO:
        return None
    key = f"divfactor:{ticker}"
    cached = db.cache_get(key, TTL["history"])
    if cached is None:
        try:
            raw = _yf().Ticker(ticker).history(period="max", interval="1d", auto_adjust=False)
            ratio = (raw["Adj Close"] / raw["Close"]).dropna()
            idx = pd.to_datetime(ratio.index)
            ratio.index = (idx.tz_localize(None) if idx.tz is not None else idx).normalize()
            if ratio.empty:
                return None
            cached = {"index": [d.strftime("%Y-%m-%d") for d in ratio.index], "ratio": [float(v) for v in ratio]}
            db.cache_set(key, cached)
        except Exception as e:
            log.warning("dividend factor failed for %s: %s", ticker, e)
            cached = db.cache_get_stale(key)
            if cached is None:
                return None
    return pd.Series(cached["ratio"], index=pd.to_datetime(cached["index"]))


def fund(ticker):
    """A fund's sector split and top holdings. Yahoo only gives the top 10, and nothing for bond or gold funds."""
    key = f"fund:{ticker}"
    cached = db.cache_get(key, 7 * 24 * 3600)
    if cached is not None:
        return cached
    if DEMO:
        return _demo_fund(ticker)
    try:
        f = _yf().Ticker(ticker).funds_data
        sectors = {FUND_SECTORS[k]: _num(v) for k, v in (f.sector_weightings or {}).items() if k in FUND_SECTORS and _num(v)}
        top = f.top_holdings
        holdings = [{"ticker": str(sym), "name": r["Name"], "weight": _num(r["Holding Percent"])} for sym, r in top.iterrows()] if top is not None else []
    except Exception as e:
        log.info("no fund data for %s: %s", ticker, e)
        return db.cache_get_stale(key) or {"sectors": {}, "holdings": []}
    out = {"sectors": sectors, "holdings": holdings}
    if not sectors and not holdings:
        # Bond and gold funds have none, but Yahoo answers a rate limit the same way: keep what's known, and ask
        # again within the hour instead of a week
        old = db.cache_get_stale(key)
        if old and (old["sectors"] or old["holdings"]):
            return old
        db.cache_set(key, out, ts=time.time() - 7 * 24 * 3600 + 3600)
        return out
    db.cache_set(key, out)
    return out


SEARCH_TYPES = {"EQUITY": "Stock", "ETF": "ETF", "MUTUALFUND": "Fund", "CRYPTOCURRENCY": "Crypto", "INDEX": "Index"}


POPULAR_MIN_CAP = 50e9  # Yahoo's most-traded list also has small speculative names; only large companies are kept
DEMO_POPULAR = ["NVDA", "MSFT", "AMZN", "AAPL", "META"]


def most_traded(n=3):
    """Today's most traded large companies on Yahoo (its "most actives" screen, US-listed, by volume), kept an hour.
    Companies worth under POPULAR_MIN_CAP dollars are left out. [] when Yahoo doesn't answer."""
    if DEMO:
        return DEMO_POPULAR[:n]
    key = "popular:v1"
    hit = db.cache_get(key, 3600)
    if hit is None:
        try:
            quotes = _yf().screen("most_actives", count=50).get("quotes", [])
        except Exception as e:
            log.info("most traded list failed: %s", e)
            return (db.cache_get_stale(key) or [])[:n]
        hit = [q["symbol"] for q in quotes if q.get("quoteType") == "EQUITY" and (q.get("marketCap") or 0) >= POPULAR_MIN_CAP]
        if hit:
            db.cache_set(key, hit)
    return hit[:n]


def search_symbols(text):
    """Yahoo's own symbol search, for anything outside the built-in list. European funds, for example, are only
    listed with an exchange suffix: VWCE doesn't exist, but VWCE.DE does."""
    text = text.strip().lower()
    if DEMO or len(text) < 2:
        return []
    key = f"search:{text}"
    cached = db.cache_get(key, 24 * 3600)
    if cached is not None:
        return cached
    try:
        quotes = _yf().Search(text, max_results=10, news_count=0, timeout=5).quotes
    except Exception as e:
        log.warning("symbol search failed for %s: %s", text, e)
        return db.cache_get_stale(key) or []
    out = [{"ticker": q["symbol"], "name": q.get("longname") or q.get("shortname") or q["symbol"],
            "market": f"{SEARCH_TYPES[q['quoteType']]} · {q.get('exchange', '')}"} for q in quotes if q.get("symbol") and q.get("quoteType") in SEARCH_TYPES]
    # Nothing found is kept for an hour, not a day: Yahoo answers a rate limit with an empty list too
    db.cache_set(key, out, ts=None if out else time.time() - 24 * 3600 + 3600)
    return out


def news(ticker, limit=12):
    key = f"news:{ticker}"
    cached = db.cache_get(key, TTL["news"])
    if cached is not None:
        return cached
    if DEMO:
        out = _demo_news(ticker)
    else:
        out = []
        try:
            for item in (_yf().Ticker(ticker).news or [])[:limit]:
                c = item.get("content", item)
                title = c.get("title")
                if not title:
                    continue
                url = (c.get("canonicalUrl") or {}).get("url") or (c.get("clickThroughUrl") or {}).get("url") or c.get("link")
                pub = (c.get("provider") or {}).get("displayName") or c.get("publisher")
                when = c.get("pubDate") or c.get("displayTime")
                if not when and c.get("providerPublishTime"):
                    when = dt.datetime.utcfromtimestamp(c["providerPublishTime"]).isoformat() + "Z"
                out.append({"title": title, "url": url, "publisher": pub, "time": when,
                            "summary": c.get("summary") or ""})
        except Exception as e:
            log.warning("news failed for %s: %s", ticker, e)
            return db.cache_get_stale(key) or []
    db.cache_set(key, out)
    return out


# ---------------------------------------------------------------- FX
def fx_rate(currency, base="USD"):
    """Units of `base` per 1 unit of `currency`. Handles pence quotes (GBp, ZAc, ILA)."""
    if not currency:
        raise DataError("The currency of this asset isn't known.")
    currency, divisor = MINOR_UNITS.get(currency, (currency, 1.0))
    if currency == base:
        return 1.0 / divisor
    if "USD" not in (currency, base):  # Yahoo's USD pairs are the reliable ones: its KWD/EUR is about 1% off
        return fx_rate(currency, "USD") / fx_rate(base, "USD") / divisor
    key = f"fx:{currency}{base}"
    cached = db.cache_get(key, TTL["fx"])
    if cached is not None:
        return cached / divisor
    if DEMO:
        rate = DEMO_FX.get(currency, 1.0) / DEMO_FX.get(base, 1.0)
    else:
        rate = None
        for sym, invert in ((f"{currency}{base}=X", False), (f"{base}{currency}=X", True)):
            try:
                h = _yf().Ticker(sym).history(period="5d")
                if h is not None and not h.empty:
                    v = float(h["Close"].dropna().iloc[-1])
                    rate = 1 / v if invert else v
                    break
            except Exception:
                continue
        if rate is None:
            log.warning("FX %s->%s unavailable from Yahoo", currency, base)
            stale = db.cache_get_stale(key)
            if stale is not None:
                _stale_fx.add(currency)
                return stale / divisor
            if currency in USD_PEGGED and base in USD_PEGGED:
                return DEMO_FX[currency] / DEMO_FX[base] / divisor
            raise DataError(f"No exchange rate available for {currency} to {base}.")
    db.cache_set(key, rate)
    _stale_fx.discard(currency)
    return rate / divisor


def fx_on(currency, base, date):
    """Units of `base` per 1 unit of `currency` on a past date, or None if Yahoo has no rate that old."""
    major, divisor = MINOR_UNITS.get(currency, (currency, 1.0))
    if major == base:
        return 1.0 / divisor
    if DEMO or fx_is_fixed(currency, base):  # a peg needs no history, and Yahoo's can be off by several percent
        return fx_rate(currency, base)
    if "USD" not in (major, base):  # as in fx_rate: its QAR/EUR history is about 4% off
        legs = fx_on(major, "USD", date), fx_on(base, "USD", date)
        return legs[0] / legs[1] / divisor if None not in legs else None
    for sym, invert in ((f"{major}{base}=X", False), (f"{base}{major}=X", True)):
        try:
            closes = history(sym, "max")["Close"]
        except DataError:
            continue
        closes = closes[closes.index <= pd.Timestamp(date)]
        if not closes.empty:
            v = float(closes.iloc[-1])
            return (1 / v if invert else v) / divisor
    return None


def fx_series(currency, base, index):
    """Units of `base` per 1 unit of `currency` on each date of `index`, or None if Yahoo has no history for the pair."""
    major, divisor = MINOR_UNITS.get(currency, (currency, 1.0))
    if major == base or DEMO or fx_is_fixed(currency, base):
        return pd.Series(fx_rate(currency, base), index=index)
    if "USD" not in (major, base):
        legs = fx_series(major, "USD", index), fx_series(base, "USD", index)
        return legs[0] / legs[1] / divisor if legs[0] is not None and legs[1] is not None else None
    # Dates older than five years need the whole history: with five years only, every older date took the oldest
    # rate in them (a 2019 price converted at a November 2021 rate)
    old = len(index) and pd.Timestamp(index[0]) < pd.Timestamp.today().normalize() - pd.DateOffset(years=5) + pd.Timedelta(days=30)
    for sym, invert in ((f"{major}{base}=X", False), (f"{base}{major}=X", True)):
        try:
            closes = history(sym, "max" if old else "5y")["Close"].dropna()
        except DataError:
            continue
        if closes.empty:
            continue
        rates = (1 / closes if invert else closes) / divisor
        out = rates.reindex(rates.index.union(index)).ffill().reindex(index)
        # A date just before the first rate (a holiday, a day the FX market had no quote) takes the first one; a date
        # further back has no rate, rather than a wrong one
        out[(out.index < rates.index[0]) & (out.index >= rates.index[0] - pd.Timedelta(days=7))] = rates.iloc[0]
        return out
    return None


# Every currency in use (ISO 4217, without funds, metals and test codes), for the converter. Rates come from Yahoo
# through the dollar; a currency Yahoo has no rate for says so when it's chosen.
CURRENCIES = {
    "AED": "UAE dirham", "AFN": "Afghan afghani", "ALL": "Albanian lek", "AMD": "Armenian dram", "ANG": "Netherlands Antillean guilder",
    "AOA": "Angolan kwanza", "ARS": "Argentine peso", "AUD": "Australian dollar", "AWG": "Aruban florin", "AZN": "Azerbaijani manat",
    "BAM": "Bosnia-Herzegovina mark", "BBD": "Barbadian dollar", "BDT": "Bangladeshi taka", "BGN": "Bulgarian lev", "BHD": "Bahraini dinar",
    "BIF": "Burundian franc", "BMD": "Bermudian dollar", "BND": "Brunei dollar", "BOB": "Bolivian boliviano", "BRL": "Brazilian real",
    "BSD": "Bahamian dollar", "BTN": "Bhutanese ngultrum", "BWP": "Botswana pula", "BYN": "Belarusian ruble", "BZD": "Belize dollar",
    "CAD": "Canadian dollar", "CDF": "Congolese franc", "CHF": "Swiss franc", "CLP": "Chilean peso", "CNY": "Chinese yuan",
    "COP": "Colombian peso", "CRC": "Costa Rican colon", "CUP": "Cuban peso", "CVE": "Cape Verdean escudo", "CZK": "Czech koruna",
    "DJF": "Djiboutian franc", "DKK": "Danish krone", "DOP": "Dominican peso", "DZD": "Algerian dinar", "EGP": "Egyptian pound",
    "ERN": "Eritrean nakfa", "ETB": "Ethiopian birr", "EUR": "Euro", "FJD": "Fijian dollar", "FKP": "Falkland Islands pound",
    "GBP": "British pound", "GEL": "Georgian lari", "GHS": "Ghanaian cedi", "GIP": "Gibraltar pound", "GMD": "Gambian dalasi",
    "GNF": "Guinean franc", "GTQ": "Guatemalan quetzal", "GYD": "Guyanese dollar", "HKD": "Hong Kong dollar", "HNL": "Honduran lempira",
    "HTG": "Haitian gourde", "HUF": "Hungarian forint", "IDR": "Indonesian rupiah", "ILS": "Israeli shekel", "INR": "Indian rupee",
    "IQD": "Iraqi dinar", "IRR": "Iranian rial", "ISK": "Icelandic krona", "JMD": "Jamaican dollar", "JOD": "Jordanian dinar",
    "JPY": "Japanese yen", "KES": "Kenyan shilling", "KGS": "Kyrgyzstani som", "KHR": "Cambodian riel", "KMF": "Comorian franc",
    "KRW": "South Korean won", "KWD": "Kuwaiti dinar", "KYD": "Cayman Islands dollar", "KZT": "Kazakhstani tenge", "LAK": "Lao kip",
    "LBP": "Lebanese pound", "LKR": "Sri Lankan rupee", "LRD": "Liberian dollar", "LSL": "Lesotho loti", "LYD": "Libyan dinar",
    "MAD": "Moroccan dirham", "MDL": "Moldovan leu", "MGA": "Malagasy ariary", "MKD": "Macedonian denar", "MMK": "Myanmar kyat",
    "MNT": "Mongolian togrog", "MOP": "Macanese pataca", "MRU": "Mauritanian ouguiya", "MUR": "Mauritian rupee", "MVR": "Maldivian rufiyaa",
    "MWK": "Malawian kwacha", "MXN": "Mexican peso", "MYR": "Malaysian ringgit", "MZN": "Mozambican metical", "NAD": "Namibian dollar",
    "NGN": "Nigerian naira", "NIO": "Nicaraguan cordoba", "NOK": "Norwegian krone", "NPR": "Nepalese rupee", "NZD": "New Zealand dollar",
    "OMR": "Omani rial", "PAB": "Panamanian balboa", "PEN": "Peruvian sol", "PGK": "Papua New Guinean kina", "PHP": "Philippine peso",
    "PKR": "Pakistani rupee", "PLN": "Polish zloty", "PYG": "Paraguayan guarani", "QAR": "Qatari riyal", "RON": "Romanian leu",
    "RSD": "Serbian dinar", "RUB": "Russian ruble", "RWF": "Rwandan franc", "SAR": "Saudi riyal", "SBD": "Solomon Islands dollar",
    "SCR": "Seychellois rupee", "SDG": "Sudanese pound", "SEK": "Swedish krona", "SGD": "Singapore dollar", "SHP": "Saint Helena pound",
    "SLE": "Sierra Leonean leone", "SOS": "Somali shilling", "SRD": "Surinamese dollar", "SSP": "South Sudanese pound",
    "STN": "Sao Tome and Principe dobra", "SYP": "Syrian pound", "SZL": "Swazi lilangeni", "THB": "Thai baht", "TJS": "Tajikistani somoni",
    "TMT": "Turkmenistani manat", "TND": "Tunisian dinar", "TOP": "Tongan pa'anga", "TRY": "Turkish lira", "TTD": "Trinidad and Tobago dollar",
    "TWD": "New Taiwan dollar", "TZS": "Tanzanian shilling", "UAH": "Ukrainian hryvnia", "UGX": "Ugandan shilling", "USD": "US dollar",
    "UYU": "Uruguayan peso", "UZS": "Uzbekistani som", "VES": "Venezuelan bolivar", "VND": "Vietnamese dong", "VUV": "Vanuatu vatu",
    "WST": "Samoan tala", "XAF": "Central African CFA franc", "XCD": "East Caribbean dollar", "XOF": "West African CFA franc",
    "XPF": "CFP franc", "YER": "Yemeni rial", "ZAR": "South African rand", "ZMW": "Zambian kwacha", "ZWG": "Zimbabwe gold",
}


def fx_is_fixed(currency, base):
    """True when the rate between two currencies doesn't move, so the purchase date doesn't matter."""
    major = MINOR_UNITS.get(currency, (currency,))[0]
    return major == base or (major in USD_PEGGED and base in USD_PEGGED)


# USD value of one unit. These are approximate: demo mode uses them all, live mode only the pegged ones.
USD_PEGGED = {"USD", "QAR", "SAR", "AED", "BHD"}
DEMO_FX = {"USD": 1.0, "EUR": 1.08, "GBP": 1.27, "CHF": 1.13, "DKK": 0.145, "SEK": 0.095, "NOK": 0.093,
           "QAR": 0.2747, "SAR": 0.2666, "AED": 0.2723, "KWD": 3.25, "BHD": 2.6525, "JPY": 0.0067, "ZAR": 0.055, "ILS": 0.27}


# ---------------------------------------------------------------- demo data
def _seed(t):
    return int(hashlib.md5(t.encode()).hexdigest()[:8], 16)


def _demo_history(ticker):
    rng = np.random.default_rng(_seed(ticker))
    n = 1260
    idx = pd.bdate_range(end=pd.Timestamp.today().normalize(), periods=n)
    crypto = ticker.endswith("-USD")
    vol = rng.uniform(0.55, 0.85) if crypto else rng.uniform(0.14, 0.42)
    mu = rng.uniform(-0.06, 0.28)
    step = 1 / 252
    rets = rng.normal((mu - 0.5 * vol ** 2) * step, vol * math.sqrt(step), n)
    p0 = rng.uniform(5, 60000) if crypto else rng.uniform(15, 450)
    close = p0 * np.exp(np.cumsum(rets))
    opn = close * np.exp(rng.normal(0, vol * math.sqrt(step) / 3, n))
    high = np.maximum(opn, close) * (1 + np.abs(rng.normal(0, 0.006, n)))
    low = np.minimum(opn, close) * (1 - np.abs(rng.normal(0, 0.006, n)))
    volume = rng.integers(1_000_000, 50_000_000, n).astype(float)
    return pd.DataFrame({"Open": opn, "High": high, "Low": low, "Close": close, "Volume": volume}, index=idx)


def _demo_intraday(ticker, interval):
    """Five sessions of 09:30-16:00 candles that wander from each demo day's open to its close."""
    minutes = int(interval.rstrip("m"))
    n = 390 // minutes
    rng = np.random.default_rng(_seed(ticker) + minutes)
    frames = []
    for day, row in _demo_history(ticker).iloc[-5:].iterrows():
        walk = np.cumsum(rng.normal(0, 1, n + 1))
        bridge = walk - np.linspace(0, 1, n + 1) * walk[-1]  # starts and ends at zero
        path = np.linspace(row["Open"], row["Close"], n + 1) + bridge * abs(row["Close"]) * 0.0015
        opn, close = path[:-1], path[1:]
        wiggle = np.abs(rng.normal(0, abs(row["Close"]) * 0.0008, n))
        idx = pd.date_range(day + pd.Timedelta(hours=9, minutes=30), periods=n, freq=f"{minutes}min")
        frames.append(pd.DataFrame({"Open": opn, "High": np.maximum(opn, close) + wiggle, "Low": np.minimum(opn, close) - wiggle,
                                    "Close": close, "Volume": rng.integers(20_000, 400_000, n).astype(float)}, index=idx))
    return pd.concat(frames)


SECTORS = ["Technology", "Healthcare", "Financial Services", "Consumer Defensive", "Energy", "Industrials",
           "Communication Services", "Consumer Cyclical", "Utilities", "Real Estate", "Basic Materials"]


def _demo_info(ticker):
    rng = np.random.default_rng(_seed(ticker) + 1)
    h = _demo_history(ticker)
    price = float(h["Close"].iloc[-1])
    qt = "CRYPTOCURRENCY" if ticker.endswith("-USD") else "ETF" if ticker in _etfs() or ticker in CORE_FUNDS else "INDEX" if ticker in MACRO else "EQUITY"
    d = {k: None for k in INFO_KEYS}
    d.update({"longName": name_of(ticker), "quoteType": qt, "currency": currency_guess(ticker),
              "fiftyTwoWeekHigh": float(h["High"].iloc[-252:].max()), "fiftyTwoWeekLow": float(h["Low"].iloc[-252:].min()),
              "longBusinessSummary": f"Demo data for {name_of(ticker)}. Prices and fundamentals are synthetic."})
    if qt == "EQUITY":
        shares = rng.uniform(2e8, 5e9)
        mcap = price / MINOR_UNITS.get(d["currency"], (None, 1.0))[1] * shares  # as on Yahoo: never in pence
        rev = mcap * rng.uniform(0.15, 1.5)
        margin = rng.uniform(-0.05, 0.35)
        d.update({
            "sector": SECTORS[_seed(ticker) % len(SECTORS)], "industry": "Banks - Diversified" if SECTORS[_seed(ticker) % len(SECTORS)] == "Financial Services" else "Demo industry",
            "marketCap": mcap, "sharesOutstanding": shares, "totalRevenue": rev,
            "trailingPE": mcap / (rev * margin) if margin > 0.01 else None,
            "forwardPE": rng.uniform(8, 40), "priceToBook": rng.uniform(0.8, 14), "enterpriseToEbitda": rng.uniform(5, 30),
            "freeCashflow": rev * rng.uniform(-0.03, 0.28), "profitMargins": margin, "operatingMargins": margin + rng.uniform(0, 0.1),
            "returnOnEquity": rng.uniform(-0.05, 0.45), "debtToEquity": rng.uniform(0.0, 2.5),
            "currentRatio": rng.uniform(0.6, 3.0), "revenueGrowth": rng.uniform(-0.08, 0.35), "earningsGrowth": rng.uniform(-0.2, 0.5),
            "dividendYield": rng.choice([0, 0, rng.uniform(0.005, 0.06)]), "payoutRatio": rng.uniform(0.1, 0.9),
            "beta": rng.uniform(0.5, 1.8), "targetMeanPrice": price * rng.uniform(0.85, 1.35),
            "recommendationKey": rng.choice(["buy", "hold", "strong_buy", "underperform"]), "numberOfAnalystOpinions": int(rng.integers(3, 45)),
            "earningsTimestampStart": time.time() + float(rng.integers(3, 80)) * 86400, "exDividendDate": time.time() + float(rng.integers(3, 80)) * 86400,
        })
    elif qt == "ETF":
        d.update({"dividendYield": rng.uniform(0.0, 0.04), "beta": rng.uniform(0.2, 1.2), "trailingPE": rng.uniform(12, 32),
                  "netExpenseRatio": round(rng.uniform(0.0005, 0.006), 4)})
    # Same raw units as Yahoo: these are percentages until normalised
    pct = {k: d[k] * 100 for k in ("debtToEquity", "dividendYield", "netExpenseRatio") if d[k] is not None}
    return _normalize_info(ticker, {**d, **pct})


def _etfs():
    from .universe import UNIVERSE
    return set(UNIVERSE["ETFs"])


def _demo_financials(ticker):
    if ticker.endswith("-USD") or ticker in _etfs():
        return []
    rng = np.random.default_rng(_seed(ticker) + 2)
    rev = rng.uniform(5e9, 3e11)
    out, year = [], dt.date.today().year - 4
    for i in range(4):
        rev *= 1 + rng.uniform(-0.05, 0.25)
        m = rng.uniform(0.02, 0.3)
        out.append({"year": str(year + i), "revenue": rev, "netIncome": rev * m, "fcf": rev * m * rng.uniform(0.6, 1.3)})
    return out


def _demo_earnings(ticker):
    if ticker.endswith("-USD") or ticker in _etfs() or ticker in MACRO:
        return []
    rng = np.random.default_rng(_seed(ticker) + 3)
    end = pd.Timestamp.today().to_period("Q").start_time - pd.Timedelta(days=1)
    out = []
    for i in range(4):
        est = float(rng.uniform(0.5, 4))
        act = est * float(rng.uniform(0.85, 1.2))
        out.append({"quarter": (end - pd.DateOffset(months=3 * i)).strftime("%Y-%m-%d"), "actual": round(act, 2), "estimate": round(est, 2), "surprise": act / est - 1})
    return out


def _demo_dividends(ticker):
    """Quarterly payments over five years at the demo yield, growing a little each year; none for funds that pay none."""
    yld = _demo_info(ticker).get("dividendYield") or 0
    if not yld or ticker.endswith("-USD") or ticker in MACRO:
        return []
    price = float(_demo_history(ticker)["Close"].iloc[-1])
    today = pd.Timestamp.today().normalize()
    out = []
    for q in range(20, 0, -1):
        day = today - pd.DateOffset(months=3 * q - 1)
        out.append((day.strftime("%Y-%m-%d"), round(price * yld / 4 * (1.04 ** (-(q // 4))), 4)))
    return out


def _demo_analysts(ticker):
    if ticker.endswith("-USD") or ticker in _etfs() or ticker in MACRO:
        return None
    rng = np.random.default_rng(_seed(ticker) + 5)
    price = float(_demo_history(ticker)["Close"].iloc[-1])
    mean = price * float(rng.uniform(0.9, 1.3))
    ratings = {k: int(rng.integers(0, n)) for k, n in (("strongBuy", 8), ("buy", 15), ("hold", 12), ("sell", 4), ("strongSell", 2))}
    return {"targets": {"low": round(mean * 0.75, 2), "mean": round(mean, 2), "median": round(mean * 1.01, 2), "high": round(mean * 1.3, 2)},
            "ratings": ratings, "ratingsMonthAgo": {**ratings, "buy": max(0, ratings["buy"] - 1)}}


def _demo_ownership(ticker):
    if ticker.endswith("-USD") or ticker in _etfs() or ticker in MACRO:
        return None
    rng = np.random.default_rng(_seed(ticker) + 6)
    price = float(_demo_history(ticker)["Close"].iloc[-1])
    today = pd.Timestamp.today().normalize()
    texts = {"buy": "Purchase at price {p:.2f} per share.", "sell": "Sale at price {p:.2f} per share.", "other": "Stock Award(Grant) at price 0.00 per share."}
    insiders = []
    for i in range(int(rng.integers(3, 12))):
        kind = str(rng.choice(["buy", "sell", "sell", "other"]))
        shares = float(rng.integers(500, 50000))
        insiders.append({"date": (today - pd.Timedelta(days=int(rng.integers(1, 360)))).strftime("%Y-%m-%d"),
                         "insider": str(rng.choice(["Smith Jane", "Lee Ken", "Garcia Ana", "Novak Petr"])), "position": str(rng.choice(["Director", "Chief Financial Officer", "Officer"])),
                         "kind": kind, "shares": shares, "value": None if kind == "other" else round(shares * price, 0), "text": texts[kind].format(p=price)})
    holder = lambda n: {"holder": n, "pct": round(float(rng.uniform(0.005, 0.08)), 4), "shares": float(rng.integers(1_000_000, 90_000_000)),
                        "change": round(float(rng.uniform(-0.05, 0.05)), 4), "reported": (today - pd.Timedelta(days=40)).strftime("%Y-%m-%d")}
    return {"insiderPct": round(float(rng.uniform(0.001, 0.15)), 4), "institutionPct": round(float(rng.uniform(0.2, 0.8)), 4),
            "institutionCount": float(rng.integers(200, 5000)), "institutions": [holder(n) for n in ("Index House", "Pension Trust", "Global Advisors")],
            "funds": [holder(n) for n in ("World Index Fund", "Dividend Fund")], "insiders": sorted(insiders, key=lambda x: x["date"], reverse=True)}


def _demo_fund(ticker):
    if ticker not in _etfs():
        return {"sectors": {}, "holdings": []}
    rng = np.random.default_rng(_seed(ticker) + 4)
    names = list(FUND_SECTORS.values())
    weights = rng.dirichlet(np.ones(len(names)))
    picks = rng.choice(["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "JPM", "XOM", "LLY"], 5, replace=False)
    return {"sectors": {n: float(w) for n, w in zip(names, weights)},
            "holdings": [{"ticker": str(p), "name": name_of(str(p)), "weight": float(rng.uniform(0.01, 0.08))} for p in picks]}


def _demo_news(ticker):
    n = name_of(ticker)
    today = dt.datetime.utcnow()
    heads = [f"{n} beats quarterly expectations on strong demand", f"Analysts debate {n} valuation after rally",
             f"{n} faces regulatory probe in key market", f"{n} announces expanded buyback programme",
             f"Sector rotation weighs on {n} shares"]
    return [{"title": h, "url": None, "publisher": "Demo Wire", "time": (today - dt.timedelta(hours=7 * i)).isoformat() + "Z",
             "summary": ""} for i, h in enumerate(heads)]
