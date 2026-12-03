"""Orders prepared, you approve. The app drafts orders from your own targets (the Rebalancing card's rules), you change
or untick any of them and approve the rest, you place them at your broker yourself, and you mark each one done with the
price you got, which records it in the ledger. ClearYield never places a trade: it has no broker connection.

The rules, all on the page (ORDER_RULES in app.js; keep them in step):
- New money goes to the asset classes below target, each in proportion to how far below it is (the same rule as the
  portfolio simulation's monthly money), so a class at or over target gets none.
- Rebalancing by selling is only when you ask for it, and only once a class has drifted more than BAND (2 points, the
  Rebalancing card's "Hold" band): then every class is brought to its target. Inside the band nothing is sold and any
  new money follows the rule above.
- Within a class, money goes to (or comes from) what you already hold there, in proportion to its value, so the mix
  inside the class stays as you chose it. A class with a target but nothing held gets no order until you name what
  to buy there (`picks`, a ticker per class, checked to be of that class): the app never picks it for you.
- Shares are whole unless you allow fractions; crypto is always fractional. Rounding is down, so a sale never sells
  more than held. Buys never spend more than the new money plus what the sales bring in: rounding a sale down would
  otherwise leave the buys short of cash. An order worth under MIN_ORDER of the base currency is dropped.
- Orders approved and not yet done count as if filled, so preparing again doesn't repeat them.
- The limit price offered is the latest close; change it before approving.
- New money never takes one holding above `max_holding` of the portfolio (Settings, 10% by default), broad index
  funds apart: what a holding at its cap can't take goes to your core fund instead, so the plan doesn't keep adding
  to whatever has grown most.
- Each order shows what it costs at your broker (Settings' `costs`: a fixed fee, a share of the order and a currency
  conversion charge when it isn't in your base currency); an order whose fee would be more than `max_drag` of it is
  left for next month, when the money can go in one larger order.
"""
import csv
import datetime as dt
import io
import math
import time

from . import data, db, ledger, portfolio
from .tax import held_over_a_year
from .universe import CORE_FUNDS

BAND = 0.02
MIN_ORDER = 1.0
CRYPTO_DECIMALS = 6
FRACTION_DECIMALS = 4
STATUSES = ("approved", "done", "cancelled")
MOVED = 0.03  # an approved order whose price has since moved more than this is flagged: the limit may be out of date


class OrderError(ValueError):
    """An order that can't be right. The message is for the user."""


def exact(x):
    """A quantity or price written in full: no rounding to six digits, no 1.2e+06."""
    return f"{x:.8f}".rstrip("0").rstrip(".")


def _round_down(shares, decimals):
    f = 10 ** decimals
    return math.floor(shares * f + 1e-9) / f


def _split(amount, weights):
    """`amount` shared out in proportion to `weights` (all >= 0)."""
    total = sum(weights.values())
    return {k: amount * w / total for k, w in weights.items()} if total > 0 else {}


def _class_amounts(val, tgt, total, new_money, sell):
    """How much each asset class should gain (+) or lose (-), in the base currency, and the rule that said so."""
    after = total + new_money
    if sell:
        drift = max(abs(val[c] / total - tgt[c]) for c in tgt) if total else 0
        if drift > BAND:
            return ({c: tgt[c] * after - val[c] for c in tgt},
                    "Every class is brought to its target: what's over is sold, what's under is bought.")
        if new_money <= 0:
            return {}, f"Every class is within {BAND * 100:.0f} points of its target, so nothing needs selling."
        within = f"Every class is within {BAND * 100:.0f} points of its target, so nothing is sold. "
    else:
        within = ""
    if new_money <= 0:
        return {}, "Enter an amount of new money, or allow selling to rebalance."
    short = {c: max(0.0, tgt[c] * after - val[c]) for c in tgt}  # these add up to at least the new money
    return _split(new_money, short), within + "New money goes to the classes below target, each in proportion to how far below it is."


def _row(ticker, base):
    """A holding row with nothing held yet: for a ticker bought by an approved order, or picked for an empty class."""
    inf = data.info(ticker)
    close = data.history(ticker, "1y")["Close"]
    return {"ticker": ticker, "name": inf.get("name"), "shares": 0.0, "price": float(close.iloc[-1]),
            "fx": data.fx_rate(inf.get("currency"), base), "currency": inf.get("currency"), "assetClass": inf.get("assetClass"),
            "value": 0.0, "asOf": close.index[-1].strftime("%Y-%m-%d"), "stale": data.is_stale(ticker)}


def _pending(rows, base):
    """Approved orders not yet done, applied to the holdings as if filled at today's price: {ticker: change in shares},
    and the rows for tickers bought but not yet held."""
    change, extra = {}, []
    for o in open_orders():
        n = (o["shares"] if o["side"] == "buy" else -o["shares"]) * split_since(o)  # in today's shares, after any split since approval
        change[o["ticker"]] = change.get(o["ticker"], 0.0) + n
        if o["ticker"] not in {r["ticker"] for r in rows} | {r["ticker"] for r in extra}:
            extra.append(_row(o["ticker"], base))
    return change, extra


def fee_of(value, currency, base, costs):
    """An order's estimated cost at the broker, in the base currency."""
    c = costs or {}
    fee = (c.get("fixed") or 0) + (c.get("pct") or 0) * value
    if currency and data.main_unit(currency) != base:
        fee += (c.get("fx_pct") or 0) * value
    return fee


def _is_core(row):
    return row.get("bucket") == "core" or row["ticker"] in CORE_FUNDS


def plan(settings, new_money=0.0, sell=False, fractional=False, picks=None):
    """Draft orders. Nothing is saved: approving saves them. `picks` is {asset class: ticker} for classes you hold
    nothing in: what to buy there."""
    if not isinstance(new_money, (int, float)) or not math.isfinite(new_money) or new_money < 0:
        raise OrderError("New money must be zero or more.")
    if picks is not None and not isinstance(picks, dict):
        raise OrderError("Picks are a ticker for each asset class.")
    picks = {str(c): str(t).strip().upper() for c, t in (picks or {}).items() if isinstance(t, str) and t.strip()}
    s = portfolio.summary(settings)
    s.pop("_series", None)
    base = s["base"]
    out = {"base": base, "newMoney": new_money, "sell": sell, "fractional": fractional, "orders": [], "notes": [], "rule": "",
           "classes": [], "spend": 0.0, "left": new_money, "pending": 0, "empty": [], "fees": 0.0,
           "cap": (settings.get("max_holding") or 10) / 100, "costs": settings.get("costs") or {}}
    costs, cap = out["costs"], out["cap"]
    if s["incomplete"]:
        out["notes"].append(f"No orders while {', '.join(s['missing'])} has no current data: the weights would be wrong.")
        return out
    if not s["positions"] and (new_money <= 0 or sell):
        out["notes"].append("You hold nothing yet: enter the amount to invest for your first order.")
        return out
    targets = settings.get("targets") or {}
    tsum = sum(targets.values())
    if tsum <= 0:
        out["notes"].append("Set asset class targets in Settings first.")
        return out

    # Holdings as they'll be once the approved orders are done
    rows = [dict(r) for r in s["positions"]]
    change, extra = _pending(rows, base)
    rows += extra
    for r in rows:
        r["shares"] = max(0.0, r["shares"] + change.get(r["ticker"], 0.0))
        r["value"] = r["shares"] * r["price"] * r["fx"]
    rows = [r for r in rows if r["shares"] > ledger.TINY]
    out["pending"] = len(open_orders())
    if out["pending"]:
        out["notes"].append(f"Counts the {out['pending']} approved order{'s' if out['pending'] > 1 else ''} not yet done as if filled at today's price.")
        waiting = reserved(settings, base)
        if waiting >= MIN_ORDER and new_money > 0:
            out["notes"].append(f"Approved orders worth about {waiting:,.0f} {base} are still waiting. This draft spends another {new_money:,.0f} {base} on top of them.")
    total = sum(r["value"] for r in rows)
    if total <= 0 and s["positions"]:
        out["notes"].append("Nothing would be left held once the approved orders are done.")
        return out
    classes = sorted(set(targets) | {r["assetClass"] for r in rows})
    tgt = {c: targets.get(c, 0) / tsum for c in classes}
    val = {c: sum(r["value"] for r in rows if r["assetClass"] == c) for c in classes}
    if not sell and any(val[c] > 0 and tgt[c] == 0 for c in classes):
        out["notes"].append("Something you hold has a 0% target: only selling moves it towards that.")
    share = lambda c: val[c] / total if total else 0.0  # noqa: E731
    amounts, out["rule"] = _class_amounts(val, tgt, total, new_money, sell)
    # Classes with money to receive and nothing held: the page asks what to buy there
    held_before = {r["assetClass"] for r in rows}
    out["empty"] = [{"assetClass": c, "amount": a, "target": tgt[c], "pick": None} for c, a in amounts.items()
                    if a >= MIN_ORDER and c not in held_before]
    for e in out["empty"]:
        t = picks.get(e["assetClass"])
        if not t:
            continue
        try:
            row = _row(t, base)
        except Exception:  # a symbol Yahoo doesn't know, or no prices
            out["notes"].append(f"{t} wasn't found with prices, so nothing goes to {e['assetClass']} yet.")
            continue
        if row["assetClass"] != e["assetClass"]:
            out["notes"].append(f"{t} is in {row['assetClass'] or 'no asset class'}, not {e['assetClass']}: pick one from {e['assetClass']}.")
            continue
        e["pick"] = t
        rows.append(row)

    planned, overflow = {}, []

    def place(row, c, part, reason):
        """One order for `row` worth about `part` (buy +, sell -): rounded, priced, its fee checked. Its value or 0."""
        t = row["ticker"]
        per_share = row["price"] * row["fx"]
        if per_share <= 0:
            return 0.0
        decimals = CRYPTO_DECIMALS if c == "Crypto" else (FRACTION_DECIMALS if fractional else 0)
        shares = _round_down(abs(part) / per_share, decimals)
        if part < 0:
            shares = min(shares, row["shares"])
        worth = shares * per_share
        if shares <= 0 or worth < MIN_ORDER:
            if abs(part) >= MIN_ORDER and worth < abs(part):
                out["notes"].append(f"{t}: {abs(part):,.0f} {base} is less than one share ({per_share:,.2f} {base}), so no order. "
                                    "Allow fractional shares if your broker has them.")
            return 0.0
        fee = fee_of(worth, row["currency"], base, costs)
        if fee > (costs.get("max_drag") or 0.01) * worth:
            out["notes"].append(f"{t}: the fee, about {fee:,.2f} {base}, would be {fee / worth:.1%} of a {worth:,.0f} {base} order, "
                                f"over your {(costs.get('max_drag') or 0.01):.1%} limit, so it's left for next month, when it can go in one larger order.")
            return 0.0
        side = "buy" if part > 0 else "sell"
        order = {"ticker": t, "name": row.get("name"), "side": side, "shares": shares, "limitPrice": row["price"],
                 "currency": row["currency"], "value": worth, "assetClass": c, "asOf": row["asOf"], "stale": row["stale"],
                 "fee": fee, "reason": reason}
        if side == "sell":
            order["gain"] = _sale_gain(t, shares, row["price"])
        out["orders"].append(order)
        out["fees"] += fee
        planned[t] = planned.get(t, 0.0) + (worth if side == "buy" else -worth)
        held_after[c] = held_after.get(c, 0.0) + (worth if side == "buy" else -worth)
        return worth if side == "buy" else -worth

    def orders_for(c, amount, budget=None):
        """The orders for one class's amount, split by what's held there; returns their value (buys +, sales -)."""
        mine = [r for r in rows if r["assetClass"] == c]
        if not mine:
            if amount > 0:
                out["notes"].append(f"{c} is under target ({share(c):.0%} of {tgt[c]:.0%}) but you hold nothing there: "
                                    f"about {amount:,.0f} {base} would go to one you choose. Enter its ticker to include it.")
            return 0.0
        moved = 0.0
        weights = {r["ticker"]: r["value"] for r in mine}
        if not sum(weights.values()):  # the ticker you picked for a class you hold nothing in
            weights = {r["ticker"]: 1.0 for r in mine}
        limit = cap * (total + new_money)
        for t, part in _split(amount, weights).items():
            row = next(x for x in mine if x["ticker"] == t)
            if part > 0 and not _is_core(row):
                room = max(0.0, limit - row["value"] - planned.get(t, 0.0))
                if part > room + 1e-9:
                    overflow.append((t, part - room))
                    part = room
                    if part < MIN_ORDER:
                        continue
            reason = (f"{c} {share(c):.1%} of the portfolio, target {tgt[c]:.1%}. "
                      f"{'Sells' if part < 0 else 'Puts'} {abs(amount):,.0f} {base} {'of' if part < 0 else 'into'} {c}"
                      + (f", {abs(part):,.0f} of it here" if abs(abs(amount) - abs(part)) >= MIN_ORDER else "")
                      + (f"; {t} is your choice, since you hold nothing in {c} yet." if not val[c] else
                         f"; {t} is {weights[t] / sum(weights.values()):.0%} of your {c}, so it takes that share." if len(mine) > 1 else "."))
            if part > 0 and not _is_core(row) and row["value"] + planned.get(t, 0.0) + part >= limit - 1e-6:
                reason += f" Stops at your {cap:.0%} limit for one holding."
            moved += place(row, c, part, reason)
        return moved

    held_after = dict(val)
    # Sales first: what they actually bring in, after rounding, pays for the buys with the new money
    raised = -sum(orders_for(c, a) for c, a in amounts.items() if a <= -MIN_ORDER)
    buys = {c: a for c, a in amounts.items() if a >= MIN_ORDER}
    held_in = {r["assetClass"] for r in rows}
    for c in [c for c in buys if c not in held_in]:  # named in a note; its money can't be spent, so it's left out of the cap
        orders_for(c, buys.pop(c))
    cash, wanted = new_money + raised, sum(buys.values())
    if wanted > cash + 1e-9:
        if cash < MIN_ORDER:
            buys = {}
        else:
            buys = {c: a * cash / wanted for c, a in buys.items()}
            out["notes"].append(f"Buys are scaled to the {cash:,.0f} {base} available: rounding the sales down raised less than the targets need.")
    spent = sum(orders_for(c, a) for c, a in buys.items())
    # What holdings at their cap couldn't take goes to your core fund, not to the stocks that have grown most
    extra = sum(x for _, x in overflow)
    if extra >= MIN_ORDER:
        names = ", ".join(sorted({t for t, _ in overflow}))
        core = sorted((r for r in rows if _is_core(r)), key=lambda r: -r["value"])
        if core:
            r = core[0]
            spent += place(r, r["assetClass"], extra, f"{names} {'is' if ', ' not in names else 'are'} at your {cap:.0%} limit for one holding, "
                                                         f"so {extra:,.0f} {base} goes to your core fund instead.")
            out["notes"].append(f"{names} reached your {cap:.0%} limit for one holding: {extra:,.0f} {base} goes to {r['ticker']} (core) instead. "
                                "Change the limit in Settings.")
        else:
            out["notes"].append(f"{names} reached your {cap:.0%} limit for one holding, and you hold no core fund to take the rest: "
                                f"{extra:,.0f} {base} is left over.")
    _join_same(out, base, costs)
    out["classes"] = [{"assetClass": c, "target": tgt[c], "now": share(c),
                       "after": held_after[c] / (total + spent - raised) if total + spent - raised else 0} for c in classes]
    out["spend"] = spent - raised  # buys less sales, in the base currency
    out["left"] = new_money + raised - spent  # cash left over (never negative: buys are capped at what's available)
    if out["fees"]:
        out["notes"].append(f"Estimated broker costs: about {out['fees']:,.2f} {base} in all, on top of the orders.")
    if not out["orders"] and not out["notes"] and amounts:
        out["notes"].append("Nothing to do: every amount came to less than one order.")
    return out


def _net_same(out, base, costs):
    """Never sell and buy the same holding: what others couldn't take (at their cap) goes to the core fund, so when that
    fund is also being sold, the sale is simply smaller."""
    for buy in [o for o in out["orders"] if o["side"] == "buy"]:
        sell = next((o for o in out["orders"] if o["side"] == "sell" and o["ticker"] == buy["ticker"]), None)
        if not sell:
            continue
        big, small = (sell, buy) if sell["shares"] >= buy["shares"] else (buy, sell)
        out["fees"] -= sell["fee"] + buy["fee"]
        out["orders"].remove(small)
        left = round(big["shares"] - small["shares"], 8)
        if left * big["value"] / big["shares"] < MIN_ORDER:
            out["orders"].remove(big)
            out["notes"].append(f"{buy['ticker']} is neither sold nor bought: the other holdings can't take more.")
            continue
        big["value"] *= left / big["shares"]
        big["shares"] = left
        big["fee"] = fee_of(big["value"], big["currency"], base, costs)
        out["fees"] += big["fee"]
        if big["side"] == "sell":
            big["gain"] = _sale_gain(big["ticker"], left, big["limitPrice"])
            big["reason"] += f" Only {big['value']:,.0f} {base} of it is sold: the other holdings can't take more."
            out["notes"].append(f"Not every class reaches its target: the other holdings are at your limit for one holding, so {big['ticker']} is sold by less.")


def _join_same(out, base, costs):
    """Two buys of one holding (its class's share, and what others at their cap couldn't take) are one order: one fee."""
    joined = []
    _net_same(out, base, costs)
    for o in out["orders"]:
        first = next((x for x in joined if x["ticker"] == o["ticker"] and x["side"] == o["side"] == "buy"), None)
        if not first:
            joined.append(o)
            continue
        out["fees"] -= first["fee"] + o["fee"]
        first["shares"] = round(first["shares"] + o["shares"], 8)
        first["value"] += o["value"]
        first["fee"] = fee_of(first["value"], first["currency"], base, costs)
        first["reason"] += " " + o["reason"]
        out["fees"] += first["fee"]
    out["orders"] = joined


def _sale_gain(ticker, shares, price):
    """A sale's gain before costs, first in first out, in the quote currency at today's price (the tax year counts it
    in your base currency at each date's rate, so a foreign holding's figure differs there). Sales already approved
    and not yet done take the oldest lots first. Whether every share sold was held over a year (None when a lot has
    no date)."""
    lots = [dict(lot) for lot in portfolio.positions().get(ticker, {}).get("lots", [])]
    ahead = sum(o["shares"] for o in open_orders() if o["ticker"] == ticker and o["side"] == "sell")
    left, cost, dates = shares, 0.0, []
    for lot in lots:
        skip = min(ahead, lot["shares"])
        ahead -= skip
        have = lot["shares"] - skip
        if left <= ledger.TINY:
            break
        if have <= ledger.TINY:
            continue
        take = min(left, have)
        cost += take * lot["cost"]
        dates.append(lot["bought"])
        left -= take
    today = dt.date.today()
    over = None if not dates or not all(dates) else all(held_over_a_year(d, today.isoformat()) for d in dates)
    return {"amount": shares * price - cost, "heldOverYear": over}


# ---- approved orders ----
def _clean(o):
    if not isinstance(o, dict):
        raise OrderError("An order isn't readable.")
    t = str(o.get("ticker") or "").strip().upper()
    side = o.get("side")
    try:
        shares, price = float(o.get("shares")), float(o.get("limitPrice", o.get("limit_price")))
    except (TypeError, ValueError):
        raise OrderError(f"{t or 'An order'}: shares and the limit price must be numbers.")
    if not t:
        raise OrderError("Every order needs a symbol.")
    if side not in ("buy", "sell"):
        raise OrderError(f"{t}: an order is a buy or a sale.")
    if not (math.isfinite(shares) and shares > 0) or not (math.isfinite(price) and price > 0):
        raise OrderError(f"{t}: shares and the limit price must be above zero.")
    return t, side, shares, price, str(o.get("reason") or "")[:500]


def reserved(settings, base):
    """What the approved orders not yet done will take in the base currency, with their estimated fees: buys, less what
    the approved sales bring in. Money already spoken for, so it isn't offered again."""
    total = 0.0
    for o in open_orders():
        value = o["shares"] * o["limit_price"] * data.fx_rate(o["currency"] or base, base)
        total += (value if o["side"] == "buy" else -value) + fee_of(value, o["currency"], base, settings.get("costs"))
    return max(0.0, total)


def concerns(orders, settings):
    """What to ask about before approving: more than the cash recorded, or an order like one already approved."""
    from . import cash
    if not isinstance(orders, list):
        return []
    clean, base, out = [_clean(o) for o in orders], settings["base_currency"], []
    waiting = {(o["ticker"], o["side"]) for o in open_orders()}
    again = sorted({t for t, side, *_ in clean if (t, side) in waiting})
    if again:
        out.append(f"You already have an approved order waiting for {', '.join(again)}.")
    have = cash.balance(base)
    if have:
        def worth(t, shares, price):
            cur = data.info(t).get("currency") or base
            v = shares * price * data.fx_rate(cur, base)
            return v, fee_of(v, cur, base, settings.get("costs"))
        buys = sum(sum(worth(t, n, px)) for t, side, n, px, _ in clean if side == "buy")
        sells = sum(v - fee for v, fee in (worth(t, n, px) for t, side, n, px, _ in clean if side == "sell"))
        free = have["balance"] - reserved(settings, base) + sells
        if buys > free + max(1.0, 0.005 * buys):
            out.append(f"These buys come to about {buys:,.0f} {base}, but you have {max(0.0, free):,.0f} {base} free"
                       f"{' after the orders already approved' if waiting else ''}.")
    return out


def approve(orders):
    """Save the orders you approved. A sale can't be for more than you hold, less sales already approved and open."""
    if not isinstance(orders, list) or not orders:
        raise OrderError("Tick at least one order to approve.")
    clean = [_clean(o) for o in orders]
    held = {t: p["shares"] for t, p in portfolio.positions().items()}
    selling = {}
    for r in open_orders():
        if r["side"] == "sell":
            selling[r["ticker"]] = selling.get(r["ticker"], 0) + r["shares"]
    for t, side, shares, _, _ in clean:
        if side == "sell":
            selling[t] = selling.get(t, 0) + shares
            if selling[t] > held.get(t, 0) + ledger.TINY:
                raise OrderError(f"{t}: selling {exact(selling[t])} shares, counting approved sales not yet done, is more than the {exact(held.get(t, 0))} held.")
        data.info(t)  # a symbol Yahoo doesn't know fails here, before anything is saved
    now = time.time()
    db.x_many("INSERT INTO orders (created, ticker, side, shares, limit_price, currency, reason, status) VALUES (?,?,?,?,?,?,?, 'approved')",
              [(now, t, side, shares, price, data.info(t).get("currency") or "", reason) for t, side, shares, price, reason in clean])
    return len(clean)


def open_orders():
    return db.q("SELECT * FROM orders WHERE status='approved' ORDER BY created, id")


def approved_on(o):
    return dt.date.fromtimestamp(o["created"]).isoformat()


def split_since(o, until=None):
    """How many of today's shares one share of the order has become through splits since it was approved: an order
    for 10 approved before a 2-for-1 split is filled as 20 at half the price."""
    until = until or dt.date.today().isoformat()
    factor = 1.0
    for when, ratio in data.splits(o["ticker"]):
        if approved_on(o) < when <= until:
            factor *= ratio
    return factor


def listing():
    """Open orders with today's price beside the limit (restated for any split since approval), and the latest done
    or cancelled."""
    out = []
    for r in open_orders():
        split = split_since(r)
        try:
            px = float(data.history(r["ticker"], "1y")["Close"].iloc[-1])
        except data.DataError:
            px = None
        limit = r["limit_price"] / split
        move = px / limit - 1 if px else None
        out.append({**r, "approvedOn": approved_on(r), "split": split, "fillShares": r["shares"] * split, "fillPrice": limit,
                    "price": px, "move": move, "moved": move is not None and abs(move) > MOVED})
    closed = db.q("SELECT * FROM orders WHERE status!='approved' ORDER BY closed DESC, id DESC LIMIT 20")
    return {"open": out, "closed": closed, "movedAt": MOVED}


def _get(oid):
    rows = db.q("SELECT * FROM orders WHERE id=?", (oid,))
    if not rows:
        raise OrderError("There's no such order.")
    return rows[0]


def _num(v, default, what):
    if v in (None, ""):
        return default
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise OrderError(f"The {what} must be a number.")
    if not math.isfinite(n):
        raise OrderError(f"The {what} must be a number.")
    return n


def mark_done(oid, shares=None, price=None, date=None, fee=None):
    """You placed it and it filled: record it in the ledger. A fee is folded into the price, as the tax year counts
    cost and proceeds (a buy costs more, a sale brings in less). Left empty, shares and price are the order's, restated
    for any split between approval and the fill. Returns the transaction's id."""
    o = _get(oid)
    if o["status"] != "approved":
        raise OrderError("This order is already closed.")
    date = date or dt.date.today().isoformat()
    try:
        dt.date.fromisoformat(date)
    except (TypeError, ValueError):
        raise OrderError("The date must look like 2026-01-31.")
    if date < approved_on(o):
        raise OrderError(f"The fill can't be before the order was approved ({approved_on(o)}).")
    split = split_since(o, date)
    shares = _num(shares, o["shares"] * split, "shares")
    price = _num(price, o["limit_price"] / split, "price")
    fee = _num(fee, 0.0, "fee")
    if not (shares > 0 and price > 0 and fee >= 0):
        raise OrderError("Shares and price must be above zero, and the fee zero or more.")
    # The fee is in the main currency (pounds), the price may be in its minor unit (pence)
    in_quote = fee * data.MINOR_UNITS.get(o["currency"], (None, 1.0))[1]
    paid = (shares * price + in_quote) / shares if o["side"] == "buy" else (shares * price - in_quote) / shares
    if paid <= 0:
        raise OrderError("The fee is more than the sale brought in.")
    note = f"Order #{oid}" + (f", fee {exact(fee)} {data.main_unit(o['currency']) if o['currency'] else ''}".rstrip() + " included in the price" if fee else "")
    # Claimed first, so a second click (or a second tab) can't record the same fill twice
    if not db.x_count("UPDATE orders SET status='done', closed=? WHERE id=? AND status='approved'", (time.time(), oid)):
        raise OrderError("This order is already closed.")
    try:
        tx = ledger.add(o["ticker"], o["side"], date, shares, paid, None, note)  # LedgerError if the ledger wouldn't add up
    except Exception:
        db.x("UPDATE orders SET status='approved', closed=NULL WHERE id=?", (oid,))
        raise
    db.x("UPDATE orders SET fill_shares=?, fill_price=?, fill_date=?, fee=?, tx_id=? WHERE id=?", (shares, price, date, fee, tx, oid))
    return tx


def recorded_already(oid, shares=None):
    """A trade recorded by hand since this order was approved that looks like its fill: the same ticker and side, and
    within 2% of the shares. Recording it again would count the purchase twice."""
    o = _get(oid)
    want = _num(shares, o["shares"] * split_since(o), "shares")
    linked = {r["tx_id"] for r in db.q("SELECT tx_id FROM orders WHERE tx_id IS NOT NULL")}
    return next((r for r in ledger.transactions() if r["ticker"] == o["ticker"] and r["kind"] == o["side"] and r["id"] not in linked
                 and (r["date"] or "") >= approved_on(o) and abs(r["shares"] - want) <= 0.02 * want), None)


def close_recorded(oid, tid):
    """The order was filled by a trade already in the ledger: close it with that trade, recording nothing new."""
    o = _get(oid)
    tx = next((r for r in ledger.transactions() if r["id"] == tid and r["ticker"] == o["ticker"] and r["kind"] == o["side"]), None)
    if not tx:
        raise OrderError("That transaction isn't this order's.")
    if not db.x_count("UPDATE orders SET status='done', closed=?, fill_shares=?, fill_price=?, fill_date=?, fee=0, tx_id=? WHERE id=? AND status='approved'",
                      (time.time(), tx["shares"], tx["price"], tx["date"], tid, oid)):
        raise OrderError("This order is already closed.")


def keep_rest(oid):
    """A part of the order filled: the rest stays approved, as its own order. Returns the shares left."""
    o = _get(oid)
    left = round(o["shares"] * split_since(o, o["fill_date"]) - (o["fill_shares"] or 0), 8)
    if o["status"] != "done" or left <= ledger.TINY:
        return 0.0
    db.x("INSERT INTO orders (created, ticker, side, shares, limit_price, currency, reason, status) VALUES (?,?,?,?,?,?,?, 'approved')",
         (time.time(), o["ticker"], o["side"], left, o["limit_price"] / split_since(o, o["fill_date"]), o["currency"], f"The rest of order #{oid}"))
    return left


def cancel(oid):
    _get(oid)
    if not db.x_count("UPDATE orders SET status='cancelled', closed=? WHERE id=? AND status='approved'", (time.time(), oid)):
        raise OrderError("This order is already closed.")


def _cell(text):
    """Text a spreadsheet won't run as a formula (a leading tab or carriage return can start one too)."""
    text = str(text or "")
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def to_csv(rows):
    """The open orders as a ticket list for your broker, quantities and prices in full (restated for any split since
    approval). Yahoo's symbol carries the exchange as a suffix (VWCE.DE is VWCE on Xetra); your broker may want the
    symbol without it."""
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Order", "Action", "Symbol (Yahoo)", "Quantity", "Order type", "Limit price", "Currency", "Approved", "Reason"])
    for r in rows:
        split = split_since(r)
        w.writerow([r["id"], r["side"].upper(), _cell(r["ticker"]), exact(r["shares"] * split), "LIMIT", exact(r["limit_price"] / split), r["currency"],
                    dt.datetime.fromtimestamp(r["created"]).strftime("%Y-%m-%d %H:%M"), _cell(r["reason"])])
    return buf.getvalue()


def check_rows(rows):
    """Orders from a backup, before they're restored: anything the pages rely on. Raises ValueError."""
    for r in rows:
        ok = (r.get("side") in ("buy", "sell") and r.get("status") in STATUSES and str(r.get("ticker") or "").strip()
              and all(isinstance(r.get(k), (int, float)) and not isinstance(r.get(k), bool) and math.isfinite(r[k]) and r[k] > 0
                      for k in ("shares", "limit_price", "created"))
              and (r["status"] != "done" or isinstance(r.get("tx_id"), int)))
        if not ok:
            raise ValueError(f"An order in the backup isn't usable (order {r.get('id', '?')}).")
