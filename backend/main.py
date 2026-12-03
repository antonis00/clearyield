"""ClearYield API + static frontend.  Run:  uvicorn backend.main:app --reload --port 8001"""
import asyncio
import datetime as dt
import json
import logging
import math
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parent.parent


def _load_env(env=ROOT / ".env"):
    if env.exists():
        for line in env.read_text(encoding="utf-8-sig").splitlines():  # -sig: Notepad can start a file with a byte-order mark
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                k = k.strip()
                os.environ.setdefault(k, v.strip().strip('"').strip("'"))


_load_env()


SERVER_AUTH = "1.3.6.1.5.5.7.3.1"


def _cert_names(der):
    """A certificate's (subject, issuer), read by Python's own parser."""
    import ssl
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".pem", delete=False, encoding="ascii") as f:
        f.write(ssl.DER_cert_to_PEM_cert(der))
    try:
        d = ssl._ssl._test_decode_cert(f.name)
        return d.get("subject"), d.get("issuer")
    finally:
        os.unlink(f.name)


def _chained_intermediates(roots, store):
    """The certificates in `store` whose chain leads up to one of `roots`, through any number of intermediates."""
    trusted = {_cert_names(der)[0] for der in roots}
    # Only those Windows allows for websites, as with the roots: a code-signing intermediate isn't wanted here
    candidates = [(der, *_cert_names(der)) for der, enc, trust in store if enc == "x509_asn" and der not in roots and (trust is True or SERVER_AUTH in trust)]
    out, added = [], True
    while added:  # an intermediate can be issued by another intermediate that's already trusted
        added = False
        for der, subject, issuer in candidates:
            if der not in out and subject != issuer and issuer in trusted:
                out.append(der)
                trusted.add(subject)
                added = True
    return out


def _trust_windows_certificates(bundle=ROOT / "data" / "ca-bundle.pem"):
    """On Windows, trust the certificates Windows trusts, as the browser does. Antivirus HTTPS scanning and company proxies re-sign secure connections with their own certificate, which Windows has but Python's
    own list doesn't, so every call to Yahoo or a cloud AI provider would fail. Both yfinance's curl_cffi and httpx
    read SSL_CERT_FILE, so one bundle covers them. A SSL_CERT_FILE you set yourself is left alone."""
    if os.name != "nt" or os.getenv("SSL_CERT_FILE"):
        return None
    try:
        import ssl

        import certifi
        pems = [Path(certifi.where()).read_text(encoding="ascii")]
        # Root certificates Windows trusts for websites (server authentication), not ones meant only for code signing
        # or email, so nothing is trusted here that Windows itself wouldn't trust for a website
        roots = [der for der, enc, trust in ssl.enum_certificates("ROOT") if enc == "x509_asn" and (trust is True or SERVER_AUTH in trust)]
        pems += [ssl.DER_cert_to_PEM_cert(der) for der in roots]
        # Plus the intermediates in Windows' CA store that chain up to one of those roots. Windows finds a missing
        # intermediate by itself; Python doesn't, so a network that inspects HTTPS through an intermediate (issued by a
        # root it installed) fails without it. One that doesn't chain to a trusted root is left out.
        pems += [ssl.DER_cert_to_PEM_cert(der) for der in _chained_intermediates(roots, ssl.enum_certificates("CA"))]
        bundle.parent.mkdir(parents=True, exist_ok=True)
        bundle.write_text("\n".join(pems), encoding="ascii")
        os.environ["SSL_CERT_FILE"] = str(bundle)
        return bundle
    except Exception as e:  # never stop the app over this: it just behaves as before
        print(f"Could not add the Windows certificates: {e}")
        return None


_trust_windows_certificates()

import httpx  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
from fastapi import BackgroundTasks, Body, FastAPI, HTTPException, Request  # noqa: E402
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402

from . import agent, ai, auth, backtest, cash, data, db, firstrun, insights, ledger, logos, mailer, orders, plan, portfolio, scorecheck, simulate, startup, stress, tax, taxlaw, taxreport  # noqa: E402
from . import indicators as ind  # noqa: E402
from .universe import COSTS_CHECKED, COUNTRY_GROUPS, FIRST_FUND_WORDS, FIRST_FUNDS, KNOWN_COSTS, MACRO, REGIONS, UNIVERSE, countries_in, search as uni_search, tickers_for  # noqa: E402

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("clearyield")
# The page checks /api/progress every second or two while data downloads, and a list asks for a logo per row; those
# requests stay out of the request log
_QUIET = ("/api/progress", "/api/ask/job/", "/api/logo/")
logging.getLogger("uvicorn.access").addFilter(lambda r: not any(q in r.getMessage() for q in _QUIET))
ALERT_INTERVAL = int(os.getenv("ALERT_CHECK_MINUTES", "15")) * 60


def clean(o):
    """Make data JSON-safe (NaN/inf -> null, numpy -> python)."""
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return None if math.isnan(f) or math.isinf(f) else f
    if isinstance(o, np.integer):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def ok(payload):
    return JSONResponse(clean(payload))


def _auto_backup():
    """This week's automatic backup, if it's due (db.auto_backup). A failure is logged and never stops the app."""
    try:
        written = db.auto_backup()
        if written:
            log.info("automatic backup written: %s", written)
    except Exception as e:
        log.warning("automatic backup failed: %s", e)


async def _alert_loop():
    while True:
        await asyncio.sleep(ALERT_INTERVAL)
        try:
            settings = db.get_settings()
            fired = await asyncio.to_thread(insights.check_alerts, settings)
            for a in fired:
                log.info("ALERT: %s", a["message"])
            await asyncio.to_thread(mailer.send_alerts, fired, settings)  # before the slower score recording
            await asyncio.to_thread(insights.record_today, settings)
            await asyncio.to_thread(_auto_backup)  # due once a week; a running app needn't be restarted for it
        except Exception as e:
            log.warning("alert check failed: %s", e)


@asynccontextmanager
async def lifespan(app):
    db.init()
    try:
        gone = db.cache_prune()
        if gone:
            log.info("removed %d cache entries not refreshed for %d days", gone, db.CACHE_KEEP_DAYS)
    except Exception as e:  # never stop the app over housekeeping
        log.warning("cache pruning failed: %s", e)
    _auto_backup()
    # The first folder listing in the background app took 2.7 s (later ones a few ms): done once now, off the main
    # path, so the folder picker opens at once the first time too
    __import__("threading").Thread(target=_warm_folders, daemon=True, name="warm-folders").start()
    tasks = [asyncio.create_task(_alert_loop())]
    if not data.DEMO and os.environ.get("CLEARYIELD_WARM", "1") != "0":
        tasks.append(asyncio.create_task(_warm_loop()))
    yield
    for task in tasks:
        task.cancel()


WARM_EVERY = 6 * 3600  # company details are kept six hours, so scoring again then finds most of them still fresh


async def _warm_loop():
    """Scores every stock in the list in the background, soon after the app starts and then every six hours, so the
    Screener, Opportunities and sector ranks don't wait about a minute for the day's first downloads, and the table
    of sector ranks is always ready."""
    await asyncio.sleep(20)
    while True:
        try:
            started = time.time()
            # The background can wait out Yahoo's pauses: nobody is waiting for it
            table = await asyncio.to_thread(insights.peer_table, db.get_settings(), True, 900)
            log.info("background scoring: %d stocks with a sector in %.0f s", len(table), time.time() - started)
        except Exception as e:  # never stop the app over a warm-up
            log.warning("background scoring failed: %s", e)
        try:  # the same stocks as the pages show them: quick now, since everything was just downloaded
            st = db.get_settings()
            await asyncio.to_thread(insights.rows_for, tickers_for(insights.followed(st)), st, 6, 900, "ranks", True, True)
        except Exception as e:
            log.warning("keeping the scores failed: %s", e)
        try:  # then the logos not yet saved: the whole list, what you hold and what you watch
            started = time.time()
            mine = list(portfolio.positions()) + [r["ticker"] for r in db.q("SELECT ticker FROM watchlist")]
            n = await asyncio.to_thread(logos.warm, mine + tickers_for(None) + [t for t in MACRO])
            if n:
                log.info("background logos: %d looked up in %.0f s", n, time.time() - started)
        except Exception as e:
            log.warning("background logos failed: %s", e)
        await asyncio.sleep(WARM_EVERY)


# No /docs, /redoc or /openapi.json: a map of every route helps nobody but someone probing the app
app = FastAPI(title="ClearYield", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
FRONT = ROOT / "frontend"


LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]"} | ({"testserver"} if os.environ.get("CLEARYIELD_TESTING") == "1" else set())  # the tests' client


@app.middleware("http")
async def only_local_addresses(request, call_next):
    """The app only listens locally. Refusing other Host headers stops a website from pointing its own domain name at
    this machine to read and change your data through your browser. CLEARYIELD_HOST adds the one private address a
    proxy on this computer (Tailscale Serve) passes on, and only once a password is set (auth.py); with a password,
    everything but the sign-in page needs it, on this computer too."""
    host = request.headers.get("host", "")
    name = host if host.endswith("]") else host.rsplit(":", 1)[0]
    extra = os.environ.get("CLEARYIELD_HOST", "").strip().lower()
    proxied = _proxied(request)
    if name not in LOCAL_HOSTS and not (extra and name.lower() == extra):
        return JSONResponse({"detail": "ClearYield only answers on localhost."}, status_code=400)
    path = request.url.path
    if path.startswith(("/api/", "/login")) and _from_another_site(request, host):
        return JSONResponse({"detail": "ClearYield only answers its own page."}, status_code=403)
    if not auth.enabled():
        if proxied or name not in LOCAL_HOSTS:
            return JSONResponse({"detail": "Set a password first: python -m backend.auth"}, status_code=403)
    elif not (path.startswith("/static/") or path in ("/login", "/favicon.ico")
              or (path == "/api/stop" and not proxied and name in LOCAL_HOSTS)  # run.bat --restart
              or auth.valid(request.cookies.get(auth.COOKIE))):
        if path.startswith("/api/"):
            return JSONResponse({"detail": "Sign in first.", "signIn": True}, status_code=401)
        return RedirectResponse("/login", status_code=303)
    return await call_next(request)


def _proxied(request):
    """Whether it came through a proxy such as Tailscale Serve (which always says so), whatever Host it claims."""
    return any(h.startswith(("x-forwarded-", "tailscale-")) or h == "forwarded" for h in request.headers)


def _from_another_site(request, host):
    """True for a request another website (or another app on this machine) made through your browser. Browsers say
    where a request came from, and a page can't change that, so this stops a site you visit from clearing the cache,
    changing your data or spending your AI allowance. Your own page, a typed address and scripts with neither header
    (the tests, curl) pass."""
    site = request.headers.get("sec-fetch-site")
    if site and site not in ("same-origin", "none"):
        return True
    origin = request.headers.get("origin")
    if origin == "null" and site == "same-origin":  # our own form: Referrer-Policy no-referrer hides its origin
        return False
    return bool(origin) and urlsplit(origin).netloc != host


@app.middleware("http")
async def always_revalidate(request, call_next):
    """Without this, browsers can reuse an old page, or another app's page on the same port, without asking."""
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-cache"
    # The page can't be framed by another site (clicks laid over it), loads nothing it doesn't need from outside (an
    # answer that slipped in an image pointing elsewhere couldn't send data out), and says nothing to other sites
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Content-Security-Policy"] = CSP
    return response


# No inline scripts (the theme is set by /static/theme.js): text that slipped past esc() can't run as script. Inline
# styles stay allowed: the page sets widths and colours in style attributes, and a style can't run code.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; "
       "base-uri 'none'; form-action 'self'; object-src 'none'")


app.mount("/static", StaticFiles(directory=FRONT), name="static")


@app.get("/")
def index():
    return FileResponse(FRONT / "index.html")


@app.get("/login")
def login_page():
    return HTMLResponse(auth.page()) if auth.enabled() else RedirectResponse("/", status_code=303)


@app.post("/login")
async def login(request: Request):
    if not auth.enabled():
        return RedirectResponse("/", status_code=303)
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > 4096:
            return HTMLResponse(auth.page("That password isn't right."), status_code=400)
    password = parse_qs(body.decode("utf-8", "replace")).get("password", [""])[0]
    if not await asyncio.to_thread(auth.check, password):
        secs = auth.wait()
        message = f"Too many wrong tries. Try again in {secs} seconds." if secs else "That password isn't right."
        return HTMLResponse(auth.page(message), status_code=429 if secs else 401)
    response = RedirectResponse("/", status_code=303)
    response.set_cookie(auth.COOKIE, auth.session(), max_age=auth.SESSION_DAYS * 86400, httponly=True,
                        samesite="strict", secure=_proxied(request))  # the proxy is https; localhost isn't
    return response


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return FileResponse(FRONT / "favicon.svg", media_type="image/svg+xml")


def T(t):
    return t.strip().upper()


def _ticker(body):
    t = T(str(body.get("ticker") or ""))
    if not t:
        raise HTTPException(400, "Enter a ticker.")
    return t


def _number(body, key, default=None):
    """A finite number from the request, or a clear refusal. `default` applies only when the field wasn't sent."""
    v = body.get(key)
    if v is None and default is not None:
        return default
    try:
        if isinstance(v, bool):  # float(True) is 1.0, which would pass for a real number
            raise TypeError
        n = float(v)
    except (TypeError, ValueError):
        raise HTTPException(400, f"{key.replace('_', ' ').capitalize()} must be a number.")
    if not math.isfinite(n):
        raise HTTPException(400, f"{key.replace('_', ' ').capitalize()} must be a real number.")
    return n


def _hist_or_404(t, period="5y"):
    try:
        return data.history(t, period)
    except data.DataError as e:
        raise HTTPException(404, str(e))


# ---------------------------------------------------------------- meta / search / macro
def _tiles(settings):
    """Every tile you can pick: the built-in ones, then your own. Ticker -> display name, in display order."""
    return {**MACRO, **{c["ticker"]: c["name"] for c in settings.get("custom_tiles") or [] if c.get("ticker") not in MACRO}}


def _tile_list(settings):
    custom = {c["ticker"] for c in settings.get("custom_tiles") or []}
    return [{"ticker": t, "name": n, "custom": t in custom} for t, n in _tiles(settings).items()]


@app.get("/api/meta")
def meta():
    settings = db.get_settings()
    return ok({"demo": data.DEMO, "ai": ai.available(), "aiInfo": {**ai.describe(), "web": agent.web_source()}, "tiles": _tile_list(settings),
               "settings": settings, "markets": [*insights.followed(settings), "ETFs", "Crypto"], "stockMarkets": insights.followed(settings), "regions": REGIONS,
               "countries": {r: countries_in(r) for r in insights.followed(settings)}, "countryGroups": COUNTRY_GROUPS, "currencies": data.CURRENCIES, "alertKinds": insights.ALERT_KINDS,
               "email": mailer.status(), "startup": startup.status(), "autoBackup": db.auto_backup_status(), "strategies": backtest.STRATEGIES,
               "taxCountries": [{"code": c, "name": taxlaw.COUNTRIES[c]["name"], "currency": taxlaw.COUNTRIES[c]["currency"]} for c in taxlaw.ORDER]})


@app.get("/api/search")
def search(q: str = ""):
    hits = uni_search(q)
    if FIRST_FUND_WORDS.search(q):  # "world fund", "which fund should I buy": the broad ones, before Yahoo's look-alikes
        hits = [*({"ticker": f["ticker"], "name": f["holds"], "market": "ETFs"} for f in FIRST_FUNDS), *(h for h in hits if h["ticker"] not in KNOWN_COSTS)]
    known = {h["ticker"] for h in hits}
    hits += [h for h in data.search_symbols(q) if h["ticker"] not in known]
    if FIRST_FUND_WORDS.search(q):
        return ok(hits[:12])  # a question about funds isn't a stock screen
    raw = T(q)
    # Words the Screener's keyword rules read ("cheap", "banks", "dividend", in any case) are offered as a screen; first
    # when every word was understood, so "CHEAP" isn't taken for a symbol, and after the stocks when some weren't
    rules = ai._parse_rules(q.strip().lower()) if q.strip() else {}
    if any(k != "ignored" for k in rules):
        row = {"ticker": q.strip(), "name": "Ask the Screener", "market": "Screener", "screen": True}
        hits = [row, *hits] if not rules.get("ignored") else [*hits[:11], row]
    elif raw and not hits and " " not in raw:
        hits.append({"ticker": raw, "name": "Look up this symbol on Yahoo Finance", "market": "Any"})
    return ok(hits[:12])


@app.get("/api/macro")
def macro():
    out = []
    settings = db.get_settings()
    chosen = set(settings.get("dashboard_tiles") or [])
    for t, label in _tiles(settings).items():
        if t not in chosen:
            continue
        try:
            c = data.history(t, "1y")["Close"]
            out.append({"ticker": t, "name": label, "price": float(c.iloc[-1]), "day": ind.ret_over(c, 1),
                        "ret1m": ind.ret_over(c, 21), "spark": [float(v) for v in c.iloc[-60:]],
                        "stale": data.is_stale(t), "asOf": c.index[-1].strftime("%Y-%m-%d")})
        except Exception:
            continue
    return ok(out)


MAX_CUSTOM_TILES = 12


@app.post("/api/tiles")
def add_tile(body: dict = Body(...)):
    """Your own dashboard tile. It's only saved once Yahoo has returned at least two days of prices for it,
    because some symbols (the Gulf indexes, for one) answer with a single day and would show an empty tile."""
    t = _ticker(body)
    if any(c in t for c in " ,/\\"):
        raise HTTPException(400, "Enter a single Yahoo symbol, like ^AEX or IWDA.AS.")
    settings = db.get_settings()
    custom = list(settings.get("custom_tiles") or [])
    if t in MACRO:
        raise HTTPException(400, f"{t} is already in the list as \"{MACRO[t]}\". Tick it above.")
    if any(c["ticker"] == t for c in custom):
        raise HTTPException(400, f"You already have a tile for {t}.")
    if len(custom) >= MAX_CUSTOM_TILES:
        raise HTTPException(400, f"You can have up to {MAX_CUSTOM_TILES} custom tiles. Remove one first.")
    try:
        close = data.history(t, "1y")["Close"].dropna()
    except data.DataError:
        raise HTTPException(400, f"Yahoo has no price history for {t}. Check the symbol on finance.yahoo.com.")
    if len(close) < 2:
        raise HTTPException(400, f"Yahoo only returns {len(close)} day of prices for {t}, so the tile would be empty. Try a fund that tracks it.")
    name = str(body.get("name") or "").strip()[:40] or data.info(t).get("name") or t
    custom.append({"ticker": t, "name": name})
    shown = list(settings.get("dashboard_tiles") or []) + [t]
    saved = db.set_settings({"custom_tiles": custom, "dashboard_tiles": [x for x in _tiles({"custom_tiles": custom}) if x in shown]})
    return ok({"settings": saved, "tiles": _tile_list(saved)})


@app.delete("/api/tiles/{ticker}")
def remove_tile(ticker: str):
    t = T(ticker)
    settings = db.get_settings()
    custom = [c for c in settings.get("custom_tiles") or [] if c["ticker"] != t]
    if len(custom) == len(settings.get("custom_tiles") or []):
        raise HTTPException(404, f"There's no custom tile for {t}.")
    saved = db.set_settings({"custom_tiles": custom, "dashboard_tiles": [x for x in settings.get("dashboard_tiles") or [] if x != t]})
    return ok({"settings": saved, "tiles": _tile_list(saved)})


# ---------------------------------------------------------------- stock research
def _candles(view, times, lines=None):
    return {"time": times, "open": view["Open"].tolist(), "high": view["High"].tolist(), "low": view["Low"].tolist(),
            "close": view["Close"].tolist(), "volume": view["Volume"].tolist(), **({k: lines[k].tolist() for k in lines.columns} if lines is not None else {})}


def _chart(t, full, period, bars):
    if period in data.INTRADAY:
        # Times are the exchange's wall clock written as UTC seconds, so the chart's axis reads in local market time.
        # The indicators are left out: they're computed on daily prices and mean something else on 5-minute candles.
        try:
            view = data.intraday(t, period)
        except data.DataError as e:
            return {**_candles(full.iloc[:0], []), "intraday": data.INTRADAY[period], "note": str(e)}
        return {**_candles(view, [int(d.timestamp()) for d in view.index]), "intraday": data.INTRADAY[period]}
    view = data.slice_period(full, period)
    lines = ind.bundle(full).loc[view.index]
    if bars == "week":
        view, lines = data.weekly(view, lines, t)
    return {**_candles(view, [d.strftime("%Y-%m-%d") for d in view.index], lines), "bars": "week" if bars == "week" else "day"}


@app.get("/api/stock/{ticker}")
def stock(ticker: str, period: str = "1y", bars: str = "day"):
    t = T(ticker)
    settings = db.get_settings()
    try:
        full, inf, sc = insights.evaluate_ticker(t, settings)
    except data.DataError as e:
        options = [h["ticker"] for h in data.search_symbols(t)][:4]
        raise HTTPException(404, f"Yahoo has no data for {t}. Did you mean {', '.join(options)}?" if options else str(e))
    c = full["Close"]
    price, prev = float(c.iloc[-1]), float(c.iloc[-2]) if len(c) > 1 else None  # some Yahoo indices have one row
    candles = _chart(t, full, period, bars)
    stats = ind.stats(c, settings.get("risk_free_rate", 0.04))
    last_year = ind.window(full, 252)
    stats.update({"price": price, "change": price - prev if prev else None, "changePct": price / prev - 1 if prev else None,
                  # Yahoo's published range, because the history here is adjusted for dividends
                  "high52": inf.get("fiftyTwoWeekHigh") or float(last_year["High"].max()),
                  "low52": inf.get("fiftyTwoWeekLow") or float(last_year["Low"].min()),
                  "asOf": c.index[-1].strftime("%Y-%m-%d"), "stale": data.is_stale(t),
                  "rsi": float(ind.rsi(c).iloc[-1])})
    try:
        bench = data.history(settings.get("benchmark", "SPY"), "5y")["Close"]
        stats["betaCalc"] = ind.beta(ind.window(c, 504), bench)
    except data.DataError:
        pass
    watched = bool(db.q("SELECT 1 FROM watchlist WHERE ticker=?", (t,)))
    return ok({"ticker": t, "info": inf, "stats": stats, "scores": sc, "candles": candles,
               "financials": data.financials(t), "watched": watched, "events": insights.upcoming(inf), "scoreHistory": insights.score_history(t)})


@app.get("/api/quote/{ticker}")
def quote(ticker: str):
    t = T(ticker)
    return ok({"ticker": t, "price": float(_hist_or_404(t, "1mo")["Close"].iloc[-1]), "currency": data.info(t).get("currency")})


@app.get("/api/stock/{ticker}/earnings")
def stock_earnings(ticker: str):
    return ok(data.earnings_record(T(ticker)))


@app.get("/api/stock/{ticker}/ownership")
def stock_ownership(ticker: str):
    """Insiders and institutions, as Yahoo reports them; null when it has nothing (funds, coins, many markets)."""
    t = T(ticker)
    own = data.ownership(t)
    return ok({**own, "summary": insights.insider_summary(own), "currency": data.main_unit(data.info(t).get("currency"))} if own else None)


@app.get("/api/stock/{ticker}/peers")
def stock_peers(ticker: str):
    """Where the stock's scores stand within its sector; null for funds, crypto and stocks without a sector."""
    try:
        return ok(insights.sector_ranks(T(ticker), db.get_settings()))
    except data.DataError as e:
        raise HTTPException(404, str(e))


@app.get("/api/stock/{ticker}/fund")
def stock_fund(ticker: str):
    t = T(ticker)
    inf = data.info(t)
    if inf.get("assetClass") != "ETFs":
        return ok({"sectors": {}, "holdings": [], "expenseRatio": None})
    cost = portfolio._cost_of(t, inf, db.get_settings())  # your figure from Settings over Yahoo's, as the Portfolio uses
    return ok({**data.fund(t), "expenseRatio": cost["costRatio"], "costFrom": cost["costFrom"]})


@app.get("/api/stock/{ticker}/news")
def stock_news(ticker: str):
    return ok(data.news(T(ticker)))


@app.post("/api/stock/{ticker}/brief")  # a POST because it can spend your AI allowance
def stock_brief(ticker: str):
    t = T(ticker)
    settings = db.get_settings()
    try:
        full, inf, sc = insights.evaluate_ticker(t, settings)
    except data.DataError as e:
        raise HTTPException(404, str(e))
    ctx = {"ticker": t, "info": inf, "scores": sc, "stats": ind.stats(full["Close"], settings.get("risk_free_rate", 0.04)),
           "news": data.news(t), "financials": data.financials(t), "price": float(full["Close"].iloc[-1])}
    return ok(ai.brief(ctx))


def _ask_error(e):
    """(status, message) for what stopped a question."""
    if isinstance(e, ValueError):
        return 400, str(e)
    if isinstance(e, httpx.TimeoutException):
        return 504, "The AI model didn't answer in time. Try again, perhaps with a narrower question."
    if "tool choice is none" in str(e).lower():  # the model kept asking for look-ups when it should have answered
        return 503, "The AI got stuck on this question. Try asking it in other words, or one thing at a time."
    if isinstance(e, (RuntimeError, httpx.HTTPError)):
        # Some connection errors carry no text at all; the page must still say what happened
        return 503, str(e)[:300] or f"The connection to the AI provider failed ({type(e).__name__}). Try again in a moment."
    log.exception("Ask failed", exc_info=e)
    return 500, "Something went wrong while answering. Try again."


def _follow(body):
    """The ids of earlier answers a question follows up, as the page sends them."""
    f = body.get("follow") or []
    return [str(x) for x in f if isinstance(x, str)][:agent.FOLLOW_MAX] if isinstance(f, list) else []


@app.post("/api/ask")  # a POST because it spends the AI allowance
def ask(body: dict = Body(...)):
    try:
        return ok(agent.ask(str(body.get("question") or ""), _follow(body)))
    except Exception as e:
        raise HTTPException(*_ask_error(e))


# A question runs in the background and the page checks on it twice a second, showing each look-up, wait and check as
# it happens (a question can take half a minute on a free plan, and one spinner line said nothing about why)
ASK_JOBS = {}       # id -> {"status", "events", "result" | "error", "at"}
ASK_JOBS_KEEP = 20


@app.post("/api/ask/start")
def ask_start(body: dict = Body(...)):
    question, follow = str(body.get("question") or "").strip(), _follow(body)
    if not question:
        raise HTTPException(400, "Ask a question.")
    if not ai.available():
        raise HTTPException(503, ai.config()["problem"] or "Ask needs an AI provider. Set AI_PROVIDER in .env (see .env.example).")
    jid = __import__("uuid").uuid4().hex[:12]
    job = ASK_JOBS[jid] = {"status": "running", "events": [], "at": time.time()}
    while len(ASK_JOBS) > ASK_JOBS_KEEP:  # finished ones go first: a question still running is never dropped from under its page
        done = next((k for k, j in list(ASK_JOBS.items()) if j["status"] != "running"), None)
        if done is None:
            break
        ASK_JOBS.pop(done, None)

    def run():
        try:
            job["result"] = agent.ask(question, follow, lambda ev: job["events"].append({**ev, "t": round(time.time() - job["at"], 1)}))
            job["status"] = "done"
        except Exception as e:
            job["code"], job["error"] = _ask_error(e)
            job["status"] = "error"
            log.warning("Ask stopped (%s): %s", job["code"], job["error"])  # so a failed question can be looked into
    __import__("threading").Thread(target=run, daemon=True).start()
    return ok({"id": jid})


@app.get("/api/ask/job/{jid}")
def ask_job(jid: str):
    job = ASK_JOBS.get(jid)
    if not job:
        raise HTTPException(404, "That question isn't running any more. Ask it again.")
    return ok({"status": job["status"], "events": job["events"], "elapsed": round(time.time() - job["at"], 1),
               **({"result": job["result"]} if "result" in job else {}), **({"error": job["error"], "code": job["code"]} if "error" in job else {})})


@app.get("/api/dcf/{ticker}")
def dcf(ticker: str, growth: float | None = None, years: int = 5, discount: float | None = None, terminal: float | None = None):
    t = T(ticker)
    full = _hist_or_404(t, "1y")
    fin = data.financials(t)
    inf = {**data.info(t), "revenueGrowth3y": insights.multi_year_growth(fin, "revenue")}  # the default growth's basis
    rates = insights.dcf_rates(inf)  # the statement currency's rough rates unless you set your own
    discount = rates["discount"] if discount is None else discount
    terminal = rates["terminal"] if terminal is None else terminal
    res = {**insights.dcf(inf, growth, years, discount, terminal), "rates": rates}
    if "fairValue" in res:
        price = float(full["Close"].iloc[-1])
        res["price"] = price
        res["marginOfSafety"] = res["fairValue"] / price - 1
        res["impliedGrowth"] = insights.implied_growth(inf, price, years, discount, terminal)
        res["grid"] = insights.sensitivity(inf, res["growth"], years, discount, terminal)
    return ok(res)


@app.get("/api/plan")
def plan_get():
    """This month's money and the goal: plan.summary()."""
    try:
        return ok(plan.summary(db.get_settings()))
    except ledger.LedgerError as e:
        raise HTTPException(409, str(e))


@app.get("/api/stress")
def stress_get():
    """Today's holdings through past market falls: stress.stress()."""
    try:
        return ok(stress.stress(db.get_settings()))
    except ledger.LedgerError as e:
        raise HTTPException(409, str(e))


@app.get("/api/month")
def month_get():
    """What you have, how it compares and what to do now: plan.this_month()."""
    try:
        return ok(plan.this_month(db.get_settings()))
    except ledger.LedgerError as e:
        raise HTTPException(409, str(e))


@app.get("/api/setup")
def setup_get():
    """The dashboard's first-run checklist: each step ticked from what's saved (firstrun.summary)."""
    return ok(firstrun.summary(db.get_settings()))


@app.post("/api/setup/dismiss")
def setup_dismiss(body: dict = Body(default={})):
    """Hide the checklist (or show it again with {"dismissed": false})."""
    db.set_settings({"setup_dismissed": bool(body.get("dismissed", True))})
    return ok(firstrun.summary(db.get_settings()))


@app.get("/api/dividends/unrecorded")
def dividends_unrecorded():
    """Dividends Yahoo lists while you held shares, with none recorded near them (portfolio.unrecorded_dividends)."""
    return ok(portfolio.unrecorded_dividends())


@app.get("/api/compare/start")
def compare_start():
    """What Compare opens with: today's most traded large companies on Yahoo (up to START_POPULAR), or your
    benchmark when Yahoo doesn't answer. Your own holdings are one click away (My holdings)."""
    popular = data.most_traded(START_POPULAR)
    bench = db.get_settings().get("benchmark") or "SPY"
    from .universe import name_of
    return ok({"tickers": popular or [bench], "popular": popular, "benchmark": bench, "names": {t: name_of(t) for t in (popular or [])}})


START_POPULAR = 5


@app.get("/api/compare")
def compare(tickers: str, period: str = "1y", currency: str = "base"):
    """Up to 8 assets side by side; `currency` is "base" (your base currency at each day's rate) or "own"."""
    ts = [T(x) for x in tickers.split(",") if x.strip()][:8]
    return ok(insights.compare(ts, period, db.get_settings(), "own" if currency == "own" else "base"))


# ---------------------------------------------------------------- screener


@app.get("/api/fx")
def fx(src: str = "EUR", dst: str = "USD"):
    """Today's rate between two currencies, for the converter: units of `dst` per one `src`."""
    src, dst = src.strip().upper(), dst.strip().upper()
    if src not in data.CURRENCIES or dst not in data.CURRENCIES:
        raise HTTPException(400, "Choose both currencies from the list.")
    try:
        rate = data.fx_rate(src, dst)
    except data.DataError as e:
        raise HTTPException(404, str(e))
    return ok({"from": src, "to": dst, "rate": rate, "stale": data.is_stale_fx(src) or data.is_stale_fx(dst)})


@app.get("/api/progress")
def progress():
    """How far the long scorings under way have got (the day's first downloads), for the page's loader."""
    return ok(insights.progress())


@app.get("/api/tax")
def tax_year(year: str = ""):
    """A tax year from the ledger: gains and losses on sales and the dividends received, in the base currency (tax.py)."""
    if year and not (year.isdigit() and len(year) == 4):
        raise HTTPException(400, "The year must look like 2026.")
    try:
        s = db.get_settings()
        out = tax.summary(s, year or None)
        if s.get("tax_residence") not in ("", "other"):
            out["residence"] = tax.residence_summary(s, year or None)
        out["countries"] = [taxlaw.public(c) | {"code": c} for c in taxlaw.ORDER]
        out["residenceCode"] = s.get("tax_residence")
        return ok(out)
    except ledger.LedgerError as e:
        raise HTTPException(400, str(e))


@app.get("/api/tax.csv")
def tax_csv(year: str = ""):
    if year and not (year.isdigit() and len(year) == 4):
        raise HTTPException(400, "The year must look like 2026.")
    settings = db.get_settings()
    if settings.get("tax_residence") not in ("", "other"):
        r = tax.residence_summary(settings, year or None)
        return Response(tax.residence_csv(r), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="clearyield-tax-{r["label"].replace("/", "-")}-{r["residence"]["code"]}.csv"'})
    s = tax.summary(settings, year or None)
    return Response(tax.to_csv(s), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="clearyield-tax-{s["year"]}.csv"'})


@app.get("/api/tax/report")
def tax_report(year: str = ""):
    """The tax year as a printable page (taxreport.py): print it or save it as a PDF from the browser."""
    if year and not (year.isdigit() and len(year) == 4):
        raise HTTPException(400, "The year must look like 2026.")
    settings = db.get_settings()
    if settings.get("tax_residence") in ("", "other"):
        raise HTTPException(400, "Choose your tax residence first (Settings, or the Tax year card).")
    try:
        r = tax.residence_summary(settings, year or None)
    except ledger.LedgerError as e:
        raise HTTPException(409, str(e))
    return Response(taxreport.html(r, settings), media_type="text/html; charset=utf-8")


@app.get("/api/scorecheck")
def score_check(round: int = 2):
    """Do the scores rank stocks by what happens next? The research in docs/score-research.md (scorecheck.py), over
    every stock in the list whatever Settings follows: the design needs all five regions, to decide on two and confirm
    on three. Built in the background the first time; until then this says how far it's got. Weights don't enter."""
    if round not in (2, 3):
        raise HTTPException(400, "The score research has rounds 2 and 3.")
    out = scorecheck.cached_or_start(universe_tickers(list(REGIONS)), "all", round)
    return ok({**out, "regions": list(REGIONS)})


def universe_tickers(regions):
    from .universe import tickers_for
    return tickers_for(regions)


@app.get("/api/opportunities")
def opportunities(markets: str = ""):
    return ok(insights.opportunities(db.get_settings(), [m.strip() for m in markets.split(",") if m.strip()]))


@app.post("/api/screener")
def screener(body: dict = Body(...)):
    settings = db.get_settings()
    if body.get("query"):
        parsed = ai.parse_query(body["query"])
        body = {**body, "filters": {**(body.get("filters") or {}), **parsed}}
        if parsed.get("countries") and not parsed.get("markets"):
            body.pop("markets", None)  # "Gulf banks" scans the Gulf's region, not every market the page has ticked
    return ok(insights.screen(body, settings))


# ---------------------------------------------------------------- watchlist
@app.get("/api/watchlist")
def watchlist():
    items = db.q("SELECT * FROM watchlist ORDER BY added")
    rows = {r["ticker"]: r for r in insights.rows_for([i["ticker"] for i in items], db.get_settings())}
    return ok([{**i, **rows.get(i["ticker"], {})} for i in items])


@app.post("/api/watchlist")
def watch_add(body: dict = Body(...)):
    t = T(body["ticker"])
    _hist_or_404(t, "1y")
    db.x("INSERT OR REPLACE INTO watchlist (ticker, tags, note, added) VALUES (?,?,?,?)",
         (t, body.get("tags", ""), body.get("note", ""), time.time()))
    return ok({"ok": True})


@app.delete("/api/watchlist/{ticker}")
def watch_del(ticker: str):
    db.x("DELETE FROM watchlist WHERE ticker=?", (T(ticker),))
    return ok({"ok": True})


# ---------------------------------------------------------------- portfolio
@app.get("/api/portfolio")
def get_portfolio():
    try:
        p = portfolio.summary(db.get_settings())
    except ledger.LedgerError as e:  # transactions that don't add up: said plainly, so they can be fixed, not a bare error
        raise HTTPException(409, f"Your transactions don't add up: {e} Fix or delete the transaction on the Portfolio page.")
    p.pop("_series")
    return ok(p)


@app.post("/api/buckets")
def set_bucket(body: dict = Body(...)):
    t = _ticker(body)
    try:
        portfolio.set_bucket(t, body.get("bucket"))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return ok({"ticker": t, "bucket": portfolio.bucket_lookup()(t)})


@app.post("/api/holdings")
def add_holding(body: dict = Body(...)):
    # A shorter way to record a purchase, used by the form on Research
    return _record({"ticker": body.get("ticker"), "kind": "buy", "date": body.get("bought", ""), "shares": body.get("shares"),
                    "price": body.get("cost"), "note": body.get("note", "")})


def _record(body):
    t, kind = _ticker(body), body.get("kind", "buy")
    withheld = None
    if kind == "dividend":
        shares, price, amount = None, None, _number(body, "amount")
        if body.get("withheld") not in (None, ""):
            withheld = _number(body, "withheld")
    else:
        shares, price, amount = _number(body, "shares"), _number(body, "price"), None
    try:
        if kind == "buy":
            try:
                _hist_or_404(t, "1y")
            except HTTPException:
                if near := _did_you_mean(t):
                    raise HTTPException(404, f"{t} isn't found. Did you mean {' or '.join(near)}?")
                raise
        if body.get("check") and (ask := _entry_concerns(t, kind, body.get("date", ""), shares, price, amount)):
            return ok({"id": None, "ask": ask})  # the page asks, then sends it again without `check`
        if kind != "dividend" and body.get("fee") not in (None, "", 0):
            fee = _number(body, "fee")
            price = _with_fee(t, kind, shares, price, fee)
            if fee:
                body = {**body, "note": f"{body.get('note') or ''} (fee {fee:g} included in the price)".strip()}
        tid = ledger.add(t, kind, body.get("date", ""), shares, price, amount, body.get("note", ""), withheld)
        return ok({"id": tid, "warning": _price_warning(t, kind, body.get("date", ""), price, "Saved, but check")})
    except ledger.LedgerError as e:
        raise HTTPException(400, str(e))


def _with_fee(t, kind, shares, price, fee):
    """The broker's fee (in the main currency) folded into the price, as an approved order's is: a buy costs more, a
    sale brings in less."""
    if fee < 0 or not shares > 0:
        raise HTTPException(400, "The fee must be zero or more.")
    per = fee * data.MINOR_UNITS.get(data.info(t).get("currency"), (None, 1.0))[1] / shares
    if kind == "sell" and per >= price:
        raise HTTPException(400, "The fee is more than the sale brought in.")
    return price + per if kind == "buy" else price - per


PRICE_SLACK = 0.10  # how far outside the day's low-high range a recorded price may be before it's queried


def _did_you_mean(t):
    """The listed symbols a bare one ("VWCE") stands for, for the message when it isn't found."""
    from .universe import UNIVERSE
    near = [x for group in UNIVERSE.values() for x in group if x.split(".")[0] == t.split(".")[0] and x != t]
    return list(dict.fromkeys(near))[:3]


def _entry_concerns(t, kind, date, shares, price, amount, skip=None):
    """What to ask about before saving a trade: one just like it is recorded already, or its price looks wrong."""
    out, date = [], str(date or "")
    same = lambda a, b: (a is None and b is None) or (a is not None and b is not None and abs(a - b) < 1e-9)  # noqa: E731
    if any(r["id"] != skip and r["ticker"] == t and r["kind"] == kind and (r["date"] or "") == date and same(r["shares"], shares)
           and same(r["price"], price) and same(r["amount"], amount) for r in ledger.transactions()):
        out.append(f"You already recorded exactly this {'dividend' if kind == 'dividend' else 'purchase' if kind == 'buy' else 'sale'} of {t}.")
    if price == 0:
        out.append("The price is 0: save it only if you really got these shares for nothing.")
    if w := _price_warning(t, kind, date, price):
        out.append(w)
    if skip is None and any(o["ticker"] == t and o["side"] == kind for o in orders.open_orders()):
        out.append(f"You have an approved order to {kind} {t}. If this is that order, press Cancel, then Done on the order in Invest, so it isn't counted twice.")
    if w := _no_session(t, kind, date):
        out.append(w)
    return out


def _no_session(t, kind, date):
    """A note when a trade is dated before the first price there is, or on a day its market was closed."""
    if kind not in ("buy", "sell") or not date:
        return None
    try:
        h = data.history(t, "max")
        day, first = pd.Timestamp(date), h.index[0]
    except (data.DataError, ValueError):
        return None
    if day < first:
        return f"Check the date: prices for {t} start on {first:%d %b %Y}."
    if day.weekday() >= 5 and day <= h.index[-1] and day not in h.index:
        return f"Check the date: {day:%d %b %Y} was a {day:%A}, and {t} didn't trade."
    return None


def _price_warning(t, kind, date, price, lead="Check"):
    """A note when a trade's price is far outside that day's trading range on Yahoo: a typo, pounds for pence, or
    another listing's currency. The trade is saved as entered; a wrong price would skew the gains and the tax figures."""
    if kind not in ("buy", "sell") or not date or not price:
        return None
    try:
        h = data.history(t, "max")
        day = h[h.index <= pd.Timestamp(date)].tail(1)
    except (data.DataError, ValueError):
        return None
    if day.empty or (pd.Timestamp(date) - day.index[-1]).days > 7:
        return None
    low, high = float(day["Low"].iloc[-1]), float(day["High"].iloc[-1])
    if low * (1 - PRICE_SLACK) <= price <= high * (1 + PRICE_SLACK):
        return None
    cur = data.info(t).get("currency") or ""
    unit = " London prices are in pence (GBp): 1.50 pounds is 150." if cur in data.MINOR_UNITS else ""
    return (f"{lead} the price: {t} traded between {low:,.2f} and {high:,.2f} {cur} on {day.index[-1]:%d %b %Y}, "
            f"and {price:,.2f} is far outside that.{unit} Yahoo's prices are adjusted for dividends since, so older days read a little lower.")


@app.get("/api/transactions")
def transactions():
    return ok(ledger.transactions())


@app.post("/api/transactions")
def add_transaction(body: dict = Body(...)):
    return _record(body)


@app.post("/api/transactions/import")
def import_transactions(body: dict = Body(...)):
    try:
        rows = ledger.parse_csv(str(body.get("text") or ""))
        for t in {r["ticker"] for r in rows if r["kind"] == "buy"}:
            try:
                data.history(t, "1y")
            except data.DataError:
                raise ledger.LedgerError(f"No price data for {t}. Check the symbol.")
        if body.get("check"):
            ask = [w for r in rows for w in _entry_concerns(r["ticker"], r["kind"], r["date"], r["shares"], r["price"], r["amount"])]
            if ask:
                return ok({"added": 0, "ask": ask})
        return ok({"added": ledger.add_many(rows)})
    except ledger.LedgerError as e:
        raise HTTPException(400, str(e))


@app.get("/api/first-funds")
def first_funds():
    return ok({"funds": FIRST_FUNDS, "checked": COSTS_CHECKED})


@app.patch("/api/transactions/{tid}")
def edit_transaction(tid: int, body: dict = Body(...)):
    """Change a recorded trade or dividend, if the ledger still adds up with the change. `check` asks first, as recording does."""
    old = next((r for r in ledger.transactions() if r["id"] == tid), None)
    if not old:
        raise HTTPException(404, "That transaction doesn't exist.")
    kind = old["kind"] or "buy"
    if kind == "dividend":
        f = {"shares": None, "price": None, "amount": _number(body, "amount"),
             "withheld": _number(body, "withheld") if body.get("withheld") not in (None, "") else None}
    else:
        f = {"shares": _number(body, "shares"), "price": _number(body, "price"), "amount": None, "withheld": None}
    date = str(body.get("date") or "")
    if body.get("check") and (ask := _entry_concerns(old["ticker"], kind, date, f["shares"], f["price"], f["amount"], tid)):
        return ok({"ask": ask})
    try:
        ledger.update(tid, date, note=str(body.get("note") or ""), **f)
    except ledger.LedgerError as e:
        raise HTTPException(400, str(e))
    return ok({"ok": True})


@app.delete("/api/transactions/ticker/{ticker}")
def delete_holding(ticker: str):
    """Every transaction of one holding: its purchases, sales and dividends."""
    n = ledger.delete_ticker(T(ticker))
    if not n:
        raise HTTPException(404, f"There are no transactions of {T(ticker)}.")
    return ok({"deleted": n})


@app.delete("/api/transactions/{tid}")
@app.delete("/api/holdings/{tid}")
def delete_transaction(tid: int):
    try:
        ledger.delete(tid)
    except ledger.LedgerError as e:
        raise HTTPException(400, f"A later sale depends on this. Delete the sale first. ({e})")
    return ok({"ok": True})


@app.post("/api/pretrade")
def pretrade(body: dict = Body(...)):
    t = T(body["ticker"])
    _hist_or_404(t, "1y")

    def num(k):
        v = body.get(k)
        return float(v) if v not in (None, "") else None
    try:
        return ok(portfolio.pretrade(db.get_settings(), t, amount=num("amount"), entry=num("entry"), stop=num("stop"), risk=num("risk")))
    except ValueError as e:
        msg = str(e)
        raise HTTPException(400, msg if not msg.startswith("could not convert") else "Amounts must be numbers.")
    except data.DataError as e:
        raise HTTPException(404, str(e))


# ---------------------------------------------------------------- orders
# Prepared by the app from your targets, approved by you, placed by you at your broker. Nothing here trades.
# ---------------------------------------------------------------- cash at the broker (cash.py)
@app.get("/api/cash")
def cash_get():
    """Your deposits and withdrawals, and the cash to invest they leave after what you bought, sold and were paid."""
    base = db.get_settings().get("base_currency", "USD")
    try:
        bal = cash.balance(base)
    except data.DataError as e:
        raise HTTPException(503, str(e))
    if bal:
        bal["reserved"] = orders.reserved(db.get_settings(), base)  # approved orders waiting: spoken for
    return ok({"entries": cash.entries(), "balance": bal, "base": base})


@app.post("/api/cash")
def cash_add(body: dict = Body(...)):
    try:
        return ok({"id": cash.add(body)})
    except cash.CashError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/cash/{cid}")
def cash_delete(cid: int):
    try:
        cash.delete(cid)
    except cash.CashError as e:
        raise HTTPException(404, str(e))
    return ok({"ok": True})

@app.post("/api/orders/plan")
def orders_plan(body: dict = Body(...)):
    try:
        return ok(orders.plan(db.get_settings(), _number(body, "new_money", 0.0), bool(body.get("sell")), bool(body.get("fractional")),
                              body.get("picks")))
    except orders.OrderError as e:
        raise HTTPException(400, str(e))


@app.get("/api/orders")
def orders_list():
    return ok(orders.listing())


@app.post("/api/orders")
def orders_approve(body: dict = Body(...)):
    try:
        if body.get("check") and (ask := orders.concerns(body.get("orders"), db.get_settings())):
            return ok({"approved": 0, "ask": ask})  # the page asks, then sends them again without `check`
        return ok({"approved": orders.approve(body.get("orders"))})
    except orders.OrderError as e:
        raise HTTPException(400, str(e))
    except data.DataError as e:
        raise HTTPException(404, str(e))


@app.post("/api/orders/{oid}/done")
def orders_done(oid: int, body: dict = Body(...)):
    try:
        if body.get("recorded"):  # it's a trade already recorded: nothing new goes into the ledger
            orders.close_recorded(oid, int(body["recorded"]))
            return ok({"transaction": int(body["recorded"])})
        if body.get("check") and (same := orders.recorded_already(oid, body.get("shares"))):
            return ok({"same": {k: same[k] for k in ("id", "date", "shares", "price")}})
        tx = orders.mark_done(oid, body.get("shares"), body.get("price"), body.get("date"), body.get("fee"))
        return ok({"transaction": tx, "left": orders.keep_rest(oid) if body.get("keep_rest") else 0.0})
    except (TypeError, ValueError) as e:  # OrderError and LedgerError are ValueErrors with a message for the user
        msg = str(e)
        raise HTTPException(400, msg if not msg.startswith("could not convert") else "Shares, price and fee must be numbers.")


@app.post("/api/orders/{oid}/cancel")
def orders_cancel(oid: int):
    try:
        orders.cancel(oid)
    except orders.OrderError as e:
        raise HTTPException(400, str(e))
    return ok({"ok": True})


@app.get("/api/orders.csv")
def orders_csv():
    return Response(orders.to_csv(orders.open_orders()), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="clearyield-orders-{dt.date.today()}.csv"'})


# ---------------------------------------------------------------- logos
@app.get("/api/logo/{ticker}")
def logo(ticker: str):
    """The company's logo, saved on this computer (logos.py). 204 when there's none: the page shows the first letter."""
    try:
        found = logos.get(ticker)
    except Exception as e:  # a logo is never worth an error page
        log.info("logo for %s failed: %s", ticker, e)
        found = None
    if not found:
        return Response(status_code=204, headers={"Cache-Control": "max-age=3600"})
    blob, media = found
    return Response(blob, media_type=media, headers={"Cache-Control": "max-age=86400", "X-Content-Type-Options": "nosniff"})


# ---------------------------------------------------------------- backtest
@app.post("/api/backtest")
def run_backtest(body: dict = Body(...)):
    t = _ticker(body)
    cost_bps = _number(body, "cost_bps", 10.0)
    df = _hist_or_404(t, "max")  # all of it, so indicators are warmed up when the chosen period starts
    start = data.slice_period(df, body.get("period", "5y")).index[0]
    try:
        res = backtest.run(df, body.get("strategy", "dca"), {}, cost_bps,
                           db.get_settings().get("risk_free_rate", 0.04), start=start)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return ok({"ticker": t, **res})


# ---------------------------------------------------------------- portfolio simulations
@app.get("/api/simulate/mix")
def simulate_mix():
    """Your holdings today as a mix to start from, with the base currency and benchmark the tests use."""
    settings = db.get_settings()
    return ok({"mix": simulate.current_mix(portfolio.summary(settings)), "base": settings["base_currency"],
               "benchmark": settings.get("benchmark"), "rebalance": simulate.REBALANCE, "periods": list(simulate.PERIODS)})


@app.post("/api/simulate/backtest")
def simulate_backtest(body: dict = Body(...)):
    settings = db.get_settings()
    bench = str(body.get("benchmark", settings.get("benchmark")) or "").strip().upper() or None
    try:
        res = simulate.backtest(body.get("mix"), settings["base_currency"], bench, str(body.get("period", "10y")),
                                str(body.get("rebalance", "yearly")), _number(body, "cost_bps", 10.0),
                                _number(body, "start_value", 10000.0), _number(body, "monthly", 0.0),
                                settings.get("risk_free_rate", 0.04), body.get("stand_ins", True) is not False)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except data.DataError as e:
        raise HTTPException(404, str(e))
    return ok(res)


@app.post("/api/simulate/future")
def simulate_future(body: dict = Body(...)):
    settings = db.get_settings()
    opt = lambda k: _number(body, k) if body.get(k) not in (None, "") else None
    try:
        res = simulate.monte_carlo(body.get("mix"), settings["base_currency"], _number(body, "years", 10.0),
                                   _number(body, "start_value", 10000.0), _number(body, "monthly", 0.0),
                                   str(body.get("rebalance", "yearly")), _number(body, "cost_bps", 10.0), str(body.get("period", "max")),
                                   int(_number(body, "paths", 5000.0)), opt("expected"), _number(body, "inflation", 0.0), opt("goal"),
                                   rf=settings.get("risk_free_rate", 0.04), stand_ins=body.get("stand_ins", True) is not False)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except data.DataError as e:
        raise HTTPException(404, str(e))
    return ok(res)


# ---------------------------------------------------------------- journal
@app.get("/api/journal")
def journal():
    return ok(db.q("SELECT * FROM journal ORDER BY ts DESC"))


def _check_entry(body):
    """Prices above zero, and for a buy a stop below the price and a target above it: anything else fires at once."""
    n = {k: _number(body, k) if body.get(k) not in (None, "") else None for k in ("price", "stop_price", "target_price")}
    for k, v in n.items():
        if v is not None and v <= 0:
            raise HTTPException(400, f"The {k.replace('_price', '')} {'must be' if k == 'price' else 'price must be'} more than zero.")
    if any(v is not None and v > 1e9 for v in n.values()):
        raise HTTPException(400, "That price is too high to be real.")
    if body.get("action") in ("sell", "trim") and n["price"] and n["stop_price"] and n["stop_price"] <= 0:
        raise HTTPException(400, "The stop price must be more than zero.")
    if body.get("action", "buy") in ("buy", "add") and n["price"]:
        if n["stop_price"] and n["stop_price"] >= n["price"]:
            raise HTTPException(400, "The stop price must be below the price you paid.")
        if n["target_price"] and n["target_price"] <= n["price"]:
            raise HTTPException(400, "The target price must be above the price you paid.")
    if body.get("review_date"):
        try:
            dt.date.fromisoformat(str(body["review_date"]))
        except ValueError:
            raise HTTPException(400, "The review date must be a date.")


@app.post("/api/journal")
def journal_add(body: dict = Body(...)):
    def num(k):
        return _number(body, k) if body.get(k) not in (None, "") else None
    _check_entry(body)
    t, settings = _ticker(body), db.get_settings()
    try:
        _, _, sc = insights.evaluate_ticker(t, settings)
    except data.DataError:  # the note matters more than the snapshot
        sc = {"composite": None, "stance": None, "factors": None}
    jid = db.x("INSERT INTO journal (ts, ticker, action, price, thesis, invalidation, stop_price, target_price, review_date, "
               "score, stance, factors, benchmark) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
               (time.time(), t, body.get("action", "buy"), num("price"), body.get("thesis", ""),
                body.get("invalidation", ""), num("stop_price"), num("target_price"), body.get("review_date", ""),
                sc["composite"], sc["stance"], json.dumps(sc["factors"]) if sc["factors"] else None, settings.get("benchmark", "SPY")))
    return ok({"id": jid})


@app.get("/api/journal/scorecard")
def journal_scorecard():
    return ok(insights.scorecard(db.get_settings()))


@app.patch("/api/journal/{jid}")
def journal_update(jid: int, body: dict = Body(...)):
    if "outcome" in body:
        db.x("UPDATE journal SET outcome=? WHERE id=?", (body.get("outcome", ""), jid))
    if "thesis" in body:  # the whole entry, as edited; its day, score and benchmark stay those of the decision
        rows = db.q("SELECT action FROM journal WHERE id=?", (jid,))
        if not rows:
            raise HTTPException(404, "That entry doesn't exist.")
        _check_entry({**body, "action": rows[0]["action"]})
        n = lambda k: _number(body, k) if body.get(k) not in (None, "") else None  # noqa: E731
        db.x("UPDATE journal SET price=?, thesis=?, invalidation=?, stop_price=?, target_price=?, review_date=? WHERE id=?",
             (n("price"), body.get("thesis", ""), body.get("invalidation", ""), n("stop_price"), n("target_price"), body.get("review_date", ""), jid))
    return ok({"ok": True})


@app.delete("/api/journal/{jid}")
def journal_del(jid: int):
    db.x("DELETE FROM journal WHERE id=?", (jid,))
    return ok({"ok": True})


# ---------------------------------------------------------------- alerts / digest
@app.get("/api/alerts")
def alerts():
    return ok(db.q("SELECT * FROM alerts ORDER BY active DESC, created DESC"))


def _check_alert(kind, value, price=None):
    if value <= 0 or (kind in ("rsi_above", "rsi_below", "score_below", "day_move") and value > 100):
        raise HTTPException(400, "The value must be more than zero." if value <= 0 else "The value must be 100 or less.")
    if price and kind in ("price_above", "price_below"):
        if not price / 20 <= value <= price * 20:
            raise HTTPException(400, f"{value:,.2f} is too far from the price, {price:,.2f}.")
        if (kind == "price_above") == (value <= price):
            raise HTTPException(400, f"The price is already {'above' if kind == 'price_above' else 'below'} that ({price:,.2f}), so the alert would go off at once.")


def _last_price(t):
    try:
        return float(data.history(t, "1y")["Close"].iloc[-1])
    except (data.DataError, IndexError):
        return None


@app.patch("/api/alerts/{aid}")
def alert_edit(aid: int, body: dict = Body(...)):
    """Change an alert's value; a triggered one is switched on again."""
    rows = db.q("SELECT kind, ticker FROM alerts WHERE id=?", (aid,))
    if not rows:
        raise HTTPException(404, "That alert doesn't exist.")
    value = _number(body, "value")
    _check_alert(rows[0]["kind"], value, _last_price(rows[0]["ticker"]) if body.get("check") else None)
    db.x("UPDATE alerts SET value=?, active=1, triggered=NULL, message=NULL, dismissed=0 WHERE id=?", (value, aid))
    return ok({"ok": True})


@app.post("/api/alerts")
def alert_add(body: dict = Body(...)):
    if body.get("kind") not in insights.ALERT_KINDS:
        raise HTTPException(400, "Unknown alert kind")
    t, value = _ticker(body), _number(body, "value")
    _check_alert(body["kind"], value, _last_price(t) if body.get("check") else None)
    _hist_or_404(t, "1y")
    aid = db.x("INSERT INTO alerts (ticker, kind, value, created) VALUES (?,?,?,?)", (t, body["kind"], value, time.time()))
    return ok({"id": aid})


@app.delete("/api/alerts/{aid}")
def alert_del(aid: int):
    db.x("DELETE FROM alerts WHERE id=?", (aid,))
    return ok({"ok": True})


@app.post("/api/alerts/{aid}/dismiss")
def alert_dismiss(aid: int):
    db.x("UPDATE alerts SET dismissed = 1 WHERE id=?", (aid,))
    return ok({"ok": True})


@app.post("/api/alerts/check")
def alert_check(background: BackgroundTasks):
    settings = db.get_settings()
    fired = insights.check_alerts(settings)
    background.add_task(mailer.send_alerts, fired, settings)  # after the reply: a slow mail server doesn't hold up the page
    return ok(fired)


@app.post("/api/email/test")
def email_test(body: dict = Body(default={})):
    """A test email to the address typed on the page (saved or not), so the setup can be checked before relying on it."""
    to = body.get("to") if isinstance(body, dict) else None
    to = to.strip() if isinstance(to, str) and to.strip() else db.get_settings()["alert_email"]
    try:
        mailer.send(to, "ClearYield test email", "This is a test from ClearYield. Alert emails will arrive like this one "
                    "when email alerts are on in Settings.\n\nDecision support, not financial advice.\n")
    except ValueError as e:
        raise HTTPException(400, str(e))
    return ok({"sent": True, "to": to})


@app.get("/api/digest")
def digest():
    settings = db.get_settings()
    shown = set(settings.get("dashboard_tiles") or [])
    try:
        return ok(insights.digest(settings, {t: name for t, name in _tiles(settings).items() if t in shown}))
    except ledger.LedgerError as e:
        raise HTTPException(409, f"Your transactions don't add up: {e} Fix or delete the transaction on the Portfolio page.")


# ---------------------------------------------------------------- settings
@app.get("/api/settings")
def settings_get():
    return ok(db.get_settings())


@app.post("/api/settings")
def settings_set(body: dict = Body(...)):
    body.pop("custom_tiles", None)  # added and removed through /api/tiles, which checks them
    if "dashboard_tiles" in body:
        tiles = body["dashboard_tiles"]
        if not isinstance(tiles, list):
            raise HTTPException(400, "Dashboard tiles must be a list of symbols.")
        body["dashboard_tiles"] = [t for t in _tiles(db.get_settings()) if t in tiles]  # known ones only, in display order
    if body.get("email_alerts") is True and not str(body.get("alert_email", db.get_settings()["alert_email"]) or "").strip():
        raise HTTPException(400, "Enter the email address to send alerts to.")
    if "core_target" in body:
        v = _number(body, "core_target")
        if not 0 <= v <= 100:
            raise HTTPException(400, "The core target is a percentage from 0 to 100.")
        body["core_target"] = v
    try:
        before = db.get_settings().get("backup_copy_dir")
        saved = db.set_settings(body)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if saved.get("backup_copy_dir") and saved["backup_copy_dir"] != before:
        # A new second folder gets today's backup at once, so the Data card can say whether it works
        latest = db.auto_backups()
        db.copy_backup(latest[0]) if latest else db.auto_backup(force=True)
    return ok(saved)


# ---------------------------------------------------------------- choosing a folder on this computer
# A web page can't learn a folder's full path, but the app runs on this computer: the page's own folder picker asks it
# what's in a folder. Instant and in the app's theme, unlike a separate dialog window. Folders only, never files.
FOLDERS_MAX = 500


def _places():
    """Where a backup copy usually goes: each drive (with its label, and whether it's removable or on the network),
    then the usual folders in the home folder."""
    import string
    out = []
    if os.name == "nt":
        import ctypes
        kinds = {2: "removable", 3: "this computer", 4: "network"}
        for letter in string.ascii_uppercase:
            root = f"{letter}:\\"
            kind = ctypes.windll.kernel32.GetDriveTypeW(root)
            if kind not in kinds or not os.path.exists(root):
                continue
            label = ctypes.create_unicode_buffer(261)
            ctypes.windll.kernel32.GetVolumeInformationW(root, label, 261, None, None, None, None, 0)
            out.append({"name": f"{label.value or 'Local disk'} ({letter}:)", "path": root, "kind": "drive", "note": kinds[kind]})
    else:
        out.append({"name": "/", "path": "/", "kind": "drive", "note": ""})
    home = Path.home()
    for name in ("Desktop", "Documents", "Downloads"):
        if (home / name).is_dir():
            out.append({"name": name, "path": str(home / name), "kind": "folder", "note": ""})
    return out


def _subfolders(path):
    """The folders in `path`, sorted, hidden and system ones left out."""
    found = []
    with os.scandir(path) as it:
        for e in it:
            try:
                if not e.is_dir(follow_symlinks=False) or e.name.startswith((".", "$")):
                    continue
                attrs = getattr(e.stat(follow_symlinks=False), "st_file_attributes", 0)
                if attrs & 0x6:  # hidden or system
                    continue
            except OSError:
                continue
            found.append({"name": e.name, "path": e.path})
    return sorted(found, key=lambda f: f["name"].lower())[:FOLDERS_MAX]


def _warm_folders():
    try:
        _places()
        _subfolders(Path.home())
    except Exception as e:  # only a warm-up
        log.info("folder warm-up skipped: %s", e)


@app.get("/api/folders")
async def folders(path: str = ""):
    """A folder's subfolders for the picker, with its parent; with no path, the drives and usual places. Answered on
    the event loop (a listing takes milliseconds), not queued behind slower requests in the worker threads: in a busy
    moment the picker took 7 s to open there."""
    if not path:
        return ok({"path": "", "parent": None, "folders": [], "places": _places()})
    p = Path(path).expanduser()
    if not p.is_absolute() or not p.is_dir():
        raise HTTPException(404, "That folder doesn't exist (any more).")
    try:
        subs = _subfolders(p)
    except PermissionError:
        raise HTTPException(403, "Windows doesn't allow reading that folder.")
    parent = str(p.parent) if p.parent != p else ""
    return ok({"path": str(p), "parent": parent, "folders": subs, "places": _places()})


@app.post("/api/folders")
def folder_new(body: dict = Body(...)):
    """A new folder inside `path`, for the picker's New folder."""
    p, name = Path(str(body.get("path") or "")), str(body.get("name") or "").strip()
    if not p.is_absolute() or not p.is_dir():
        raise HTTPException(400, "Choose where to make the folder first.")
    if not name or name in (".", "..") or len(name) > 120 or any(c in name for c in '<>:"/\\|?*') or name.endswith((".", " ")):
        raise HTTPException(400, "A folder name can't be empty or contain < > : \" / \\ | ? *.")
    new = p / name
    try:
        new.mkdir(exist_ok=False)
    except FileExistsError:
        raise HTTPException(400, f"There's already a folder called {name} there.")
    except OSError as e:
        raise HTTPException(403, f"Windows didn't allow making it: {e.strerror or e}.")
    return ok({"path": str(new)})


# ---------------------------------------------------------------- start with Windows
@app.get("/api/startup")
def startup_get():
    return ok(startup.status())


@app.post("/api/startup")
def startup_set(body: dict = Body(...)):
    if not isinstance(body.get("enabled"), bool):
        raise HTTPException(400, "Say whether to start with Windows: enabled true or false.")
    try:
        return ok(startup.enable() if body["enabled"] else startup.disable())
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/stop")
def stop():
    """Stop this copy of the app, for `run.bat --restart` to replace one running in the background with new code.
    Only this computer can ask (the middleware), and a page on another site can't."""
    import threading
    log.info("stopping, as asked")
    threading.Timer(0.5, lambda: os._exit(0)).start()  # after the reply has gone
    return ok({"stopping": True})


# ---------------------------------------------------------------- backup
@app.get("/api/backup")
def backup():
    name = f"clearyield-backup-{dt.date.today().isoformat()}.json"
    return JSONResponse(db.export_user_data(), headers={"Content-Disposition": f'attachment; filename="{name}"'})


@app.post("/api/backup/restore")
def backup_restore(body: dict = Body(...)):
    try:
        # Under the ledger's write lock, so a transaction or an order's fill can't land halfway through
        with ledger._WRITE:
            ledger.replay(db.read_backup(body)["transactions"])  # LedgerError is a ValueError
            saved = db.before_restore()  # what was here, kept so a wrong file can be undone
            db.restore_user_data(body)
    except (ValueError, KeyError) as e:
        raise HTTPException(400, str(e))
    return ok({"ok": True, "before": saved.name, "folder": str(saved.parent)})


@app.post("/api/cache/clear")
def cache_clear():
    db.cache_expire()
    return ok({"ok": True})
