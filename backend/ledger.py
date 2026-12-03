"""The transaction ledger: every buy, sale and dividend. Open lots and realised results are worked out from it,
matching each sale to the oldest shares still held (first in, first out)."""
import csv
import datetime as dt
import io
import math

from . import db

KINDS = ("buy", "sell", "dividend")
TINY = 1e-9


# Checking the ledger and writing to it happen as one step: two sales sent at once (a double click, an order marked
# done while a sale is typed) both passed the "enough shares" check and oversold, and every page reading the ledger failed
_WRITE = __import__("threading").RLock()


def _serial(fn):
    def wrapped(*args, **kwargs):
        with _WRITE:
            return fn(*args, **kwargs)
    wrapped.__name__, wrapped.__doc__ = fn.__name__, fn.__doc__
    return wrapped


class LedgerError(ValueError):
    """Transactions that can't be right, such as selling more than was held. The message is for the user."""


def _order(t):
    # By date, with undated lots first because they can only be older. On the same day, buys come before sales.
    return t.get("date") or "", 0 if (t.get("kind") or "buy") == "buy" else 1, t.get("id") or 0


def _positive(t, key, allow_zero=False):
    v = t.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 or (v == 0 and not allow_zero):
        raise LedgerError(f"{t.get('ticker')}: {key} must be {'zero or more' if allow_zero else 'above zero'}.")
    return v


def _valid_date(t, required):
    date = t.get("date") or ""
    if not date:
        if required:
            raise LedgerError(f"{t.get('ticker')}: sales and dividends need a date.")
        return ""
    try:
        dt.date.fromisoformat(date)
    except (TypeError, ValueError):
        raise LedgerError(f"{t.get('ticker')}: the date must look like 2025-01-31.")
    return date


def split_factor(splits, date):
    """How many of today's shares one share bought on `date` has become. A split on the trade's own date has already
    happened by then: Yahoo dates a split by its first trading day at the new price."""
    factor = 1.0
    for when, ratio in splits:
        if date < when:
            factor *= ratio
    return factor


def in_todays_shares(rows, splits_of=None):
    """Buys and sales dated before a split, restated in today's shares: 10 bought at 1,200 before a 10-for-1 split
    become 100 at 120. The money is unchanged, and the units now match Yahoo's split-adjusted prices and any sales
    entered after the split. Undated buys are left as entered, since it can't be known which side of a split they fall."""
    if splits_of is None:
        from . import data  # here, not at the top: data doesn't need the ledger, and tests swap data's functions
        splits_of = data.splits
    known, out = {}, []
    for t in rows:
        kind = t.get("kind") or "buy"
        if kind in ("buy", "sell") and t.get("date") and isinstance(t.get("shares"), (int, float)) and isinstance(t.get("price"), (int, float)):
            if t["ticker"] not in known:
                known[t["ticker"]] = splits_of(t["ticker"])
            factor = split_factor(known[t["ticker"]], t["date"])
            if factor != 1.0:
                t = {**t, "shares": t["shares"] * factor, "price": t["price"] / factor, "split": factor}
        out.append(t)
    return out


def replay(rows, splits_of=None):
    """{ticker: {"lots": open lots, "sales": each sale per lot it came from, "dividends": [...]}}, in today's shares.
    Raises LedgerError."""
    book = {}
    for t in sorted(in_todays_shares(rows, splits_of), key=_order):
        kind = t.get("kind") or "buy"
        if kind not in KINDS:
            raise LedgerError(f"{t.get('ticker')}: unknown transaction type '{kind}'.")
        p = book.setdefault(t["ticker"], {"lots": [], "sales": [], "dividends": []})
        date = _valid_date(t, required=kind != "buy")
        if kind == "buy":
            p["lots"].append({"id": t.get("id"), "ticker": t["ticker"], "shares": _positive(t, "shares"), "cost": _positive(t, "price", True),
                              "bought": date, "note": t.get("note") or "", "split": t.get("split", 1.0)})
        elif kind == "dividend":
            if t.get("withheld") is not None:
                _positive(t, "withheld", True)
            p["dividends"].append({"id": t.get("id"), "date": date, "amount": _positive(t, "amount"), "withheld": t.get("withheld")})
        else:
            left, price = _positive(t, "shares"), _positive(t, "price", True)
            if sum(lot["shares"] for lot in p["lots"]) < left - TINY:
                raise LedgerError(f"{t['ticker']}: selling {left:g} shares on {date or 'an unknown date'} is more than were held then.")
            while left > TINY:
                lot = p["lots"][0]
                take = min(left, lot["shares"])
                p["sales"].append({"id": t.get("id"), "ticker": t["ticker"], "shares": take, "price": price, "date": date, "cost": lot["cost"], "bought": lot["bought"]})
                left -= take
                lot["shares"] -= take
                if lot["shares"] <= TINY:
                    p["lots"].pop(0)
    return book


def xirr(flows):
    """Annual return from dated cash flows, [(date, amount)] with money in as negative. None if it can't be worked out,
    or if they span under a month, when an annual figure would mislead."""
    if not flows or not any(a < 0 for _, a in flows) or not any(a > 0 for _, a in flows):
        return None
    start = min(d for d, _ in flows)
    if (max(d for d, _ in flows) - start).days < 30:
        return None

    def npv(rate):
        return sum(a / (1 + rate) ** ((d - start).days / 365) for d, a in flows)
    lo, hi = -0.99, 100.0
    if npv(lo) * npv(hi) > 0:
        return None
    for _ in range(200):
        mid = (lo + hi) / 2
        if npv(lo) * npv(mid) <= 0:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


def transactions():
    return db.q("SELECT * FROM transactions ORDER BY date DESC, id DESC")


def held_tickers():
    return [t for t, p in replay(transactions()).items() if p["lots"]]


@_serial
def add(ticker, kind, date="", shares=None, price=None, amount=None, note="", withheld=None):
    """Record a transaction if the ledger still adds up with it. Returns its id. `withheld` is a dividend's tax
    withheld at source, in the currency paid (the amount is what arrived, after it)."""
    if kind not in KINDS:
        raise LedgerError(f"Unknown transaction type '{kind}'.")
    date = _valid_date({"ticker": ticker, "date": date}, required=kind != "buy")
    if date and dt.date.fromisoformat(date) > dt.date.today():
        raise LedgerError("The date can't be in the future.")
    rows = db.q("SELECT * FROM transactions")
    if kind != "buy" and not any(r["ticker"] == ticker and r["kind"] == "buy" for r in rows):
        raise LedgerError(f"There's no purchase of {ticker} to go with this.")
    if kind != "dividend":
        withheld = None
    row = {"ticker": ticker, "kind": kind, "date": date, "shares": shares, "price": price, "amount": amount, "note": note, "withheld": withheld, "id": 1 << 60}
    replay(rows + [row])
    return db.x("INSERT INTO transactions (ticker, kind, date, shares, price, amount, note, withheld) VALUES (?,?,?,?,?,?,?,?)",
                (ticker, kind, date, shares, price, amount, note, withheld))


def parse_csv(text):
    """Turn pasted lines of ticker,shares,price,date,type,note,withheld into transaction rows. Type defaults to buy,
    and for a dividend the price column holds the total received and `withheld` (optional) the tax withheld at source.
    Raises LedgerError naming the line."""
    rows = []
    for number, cells in enumerate(csv.reader(io.StringIO(text.strip())), 1):
        cells = [c.strip() for c in cells]
        if not any(cells) or (number == 1 and cells[0].lower() == "ticker"):
            continue
        try:
            if len(cells) < 3:
                raise LedgerError("expected at least ticker, shares and price.")
            cells += [""] * (7 - len(cells))
            ticker, shares, price, date, kind, note, withheld = cells[:7]
            kind = (kind or "buy").lower()
            if not ticker:
                raise LedgerError("the ticker is missing.")
            if kind not in KINDS:
                raise LedgerError(f"unknown type '{kind}'.")
            date = _valid_date({"ticker": ticker, "date": date}, required=kind != "buy")
            if date and dt.date.fromisoformat(date) > dt.date.today():
                raise LedgerError("the date is in the future.")
            amount_or_price = float(price.replace(",", ""))
            row = {"ticker": ticker.upper(), "kind": kind, "date": date, "note": note, "shares": None, "price": None, "amount": None, "withheld": None}
            if kind == "dividend":
                row["amount"] = amount_or_price
                if withheld:
                    row["withheld"] = float(withheld.replace(",", ""))
                    _positive(row, "withheld", True)
            else:
                row["shares"], row["price"] = float(shares.replace(",", "")), amount_or_price
            _positive(row, "amount") if kind == "dividend" else (_positive(row, "shares"), _positive(row, "price", True))
        except ValueError as e:  # includes LedgerError
            raise LedgerError(f"Line {number}: {e}" if isinstance(e, LedgerError) else f"Line {number}: shares and price must be numbers.")
        rows.append({**row, "id": (1 << 60) + number})
    if not rows:
        raise LedgerError("There's nothing to add. Paste lines like: AAPL,10,150,2024-06-03")
    return rows


@_serial
def add_many(rows):
    """Record several transactions if the ledger still adds up with all of them. Adds all or none."""
    existing = db.q("SELECT * FROM transactions")
    for r in rows:
        if r["kind"] != "buy" and not any(x["ticker"] == r["ticker"] and (x.get("kind") or "buy") == "buy" for x in existing + rows):
            raise LedgerError(f"There's no purchase of {r['ticker']} to go with its {r['kind']}.")
    replay(existing + rows)
    db.x_many("INSERT INTO transactions (ticker, kind, date, shares, price, amount, note, withheld) VALUES (?,?,?,?,?,?,?,?)",
              [(r["ticker"], r["kind"], r["date"], r["shares"], r["price"], r["amount"], r["note"], r.get("withheld")) for r in rows])
    return len(rows)


@_serial
def update(tid, date, shares=None, price=None, amount=None, note="", withheld=None):
    """Change a transaction (never its ticker or type) if the ledger still adds up with it."""
    rows = db.q("SELECT * FROM transactions")
    old = next((r for r in rows if r["id"] == tid), None)
    if not old:
        raise LedgerError("That transaction doesn't exist.")
    date = _valid_date({"ticker": old["ticker"], "date": date}, required=(old["kind"] or "buy") != "buy")
    if date and dt.date.fromisoformat(date) > dt.date.today():
        raise LedgerError("The date can't be in the future.")
    new = {**old, "date": date, "shares": shares, "price": price, "amount": amount, "note": note, "withheld": withheld}
    replay([new if r["id"] == tid else r for r in rows])
    db.x("UPDATE transactions SET date=?, shares=?, price=?, amount=?, note=?, withheld=? WHERE id=?", (date, shares, price, amount, note, withheld, tid))


@_serial
def delete_ticker(ticker):
    """Delete every transaction of one holding (purchases, sales and dividends) in one go. Other holdings don't
    depend on them, so the ledger still adds up. Returns how many were deleted."""
    n = len(db.q("SELECT id FROM transactions WHERE ticker=?", (ticker,)))
    db.x("DELETE FROM transactions WHERE ticker=?", (ticker,))
    return n


@_serial
def delete(tid):
    """Delete a transaction unless a later sale depends on it."""
    replay([r for r in db.q("SELECT * FROM transactions") if r["id"] != tid])
    db.x("DELETE FROM transactions WHERE id=?", (tid,))
