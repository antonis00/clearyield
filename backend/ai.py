"""Optional LLM layer. Everything degrades gracefully to rule-based output when no provider is set up, or a call fails.

Providers, chosen in .env (see .env.example):
- anthropic: the Anthropic Messages API.
- openai_compatible: any server with an OpenAI-style /chat/completions, such as Ollama, LM Studio, OpenRouter or Groq.
"""
import ipaddress
import json
import os
import re
from urllib.parse import urlparse

import httpx

ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-5"
PLACEHOLDER_KEYS = {"my_api_key", "your_api_key", "your-api-key", "api_key", "changeme", "xxx", "..."}
THINKING_ROOM = 6  # times the usual reply allowance, when a model may think first
LOCAL_TIMEOUT, REMOTE_TIMEOUT = 180, 90  # a small model on a laptop can take minutes to write a brief
# Recognisable names for well-known OpenAI-compatible servers, shown in the sidebar
KNOWN_SERVERS = {"11434": "Ollama", "1234": "LM Studio", "openrouter.ai": "OpenRouter", "api.groq.com": "Groq", "api.openai.com": "OpenAI"}
SYSTEM = (
    "You are a careful equity research assistant inside a personal investing dashboard. "
    "Use ONLY the data provided. Be concise, concrete and balanced: always give both the bull and the bear case, "
    "name the key risks, and say what would change the view. Never promise returns and never present output as "
    "personalised financial advice; frame conclusions as considerations for the user's own decision."
)


def _env(name):
    return (os.getenv(name) or "").strip()


def _is_local(url):
    host = urlparse(url).hostname or ""
    if host in ("localhost", "host.docker.internal") or host.endswith(".local"):
        return True
    try:
        return ipaddress.ip_address(host).is_private or ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _server_name(url):
    parsed = urlparse(url)
    for key, name in KNOWN_SERVERS.items():
        if key in (parsed.hostname or "", str(parsed.port or "")):
            return name
    return parsed.hostname or url


def config():
    """The provider in use, read from the environment on every call so a changed .env needs only a restart.
    With no AI_PROVIDER, an ANTHROPIC_API_KEY on its own still turns on the Anthropic provider, as before."""
    provider = _env("AI_PROVIDER").lower() or ("anthropic" if _env("ANTHROPIC_API_KEY") or _env("AI_API_KEY") else "none")
    if provider == "anthropic":
        base = (_env("AI_BASE_URL") or "https://api.anthropic.com/v1").rstrip("/")
        out = {"provider": provider, "base": base, "key": _env("AI_API_KEY") or _env("ANTHROPIC_API_KEY"),
               "model": _env("AI_MODEL") or _env("ANTHROPIC_MODEL") or ANTHROPIC_DEFAULT_MODEL, "server": "Anthropic"}
        out["problem"] = None if out["key"] else "Anthropic needs AI_API_KEY (or ANTHROPIC_API_KEY)."
    elif provider == "openai_compatible":
        base = _env("AI_BASE_URL").rstrip("/")
        out = {"provider": provider, "base": base, "key": _env("AI_API_KEY"), "model": _env("AI_MODEL"), "server": _server_name(base) if base else ""}
        out["problem"] = None if base and out["model"] else "openai_compatible needs AI_BASE_URL and AI_MODEL."
    else:
        out = {"provider": "none", "base": "", "key": "", "model": "", "server": "",
               "problem": None if provider in ("none", "off", "") else f"Unknown AI_PROVIDER '{provider}'. Use anthropic or openai_compatible."}
    # AI_THINKING=off asks a reasoning model to answer straight away. On Ollama only reasoning_effort "none" does this
    # through /chat/completions (its own "think": false is ignored there); a model left thinking can spend a short
    # reply's whole token allowance on reasoning and return nothing.
    # AI_THINKING=on (or low/medium/high, for models with effort levels such as gpt-oss on Groq) lets it think, with a
    # much larger allowance so the reasoning can't use up the reply.
    t = _env("AI_THINKING").lower()
    out["thinking"] = ("off" if t in ("off", "false", "no", "0", "none") else "on" if t in ("on", "true", "yes", "1")
                       else t if t in ("low", "medium", "high") else "default")
    # AI_API_KEY may hold several keys separated by commas: the first one not resting after a limit is used
    out["keys"] = split_keys(out.get("key", ""))
    out["key"] = next((k for k in out["keys"] if not key_resting(k)), out["keys"][0] if out["keys"] else "")
    # A key still set to the example text would fail on every call, so it counts as not set up
    if out.get("key", "").lower() in PLACEHOLDER_KEYS and not out["problem"]:
        out["problem"] = f"AI_API_KEY in .env is still the placeholder '{out['key']}'. Put your key there and restart the app."
    try:
        out["timeout"] = float(_env("AI_TIMEOUT")) if _env("AI_TIMEOUT") else (LOCAL_TIMEOUT if _is_local(out["base"]) else REMOTE_TIMEOUT)
    except ValueError:
        out["timeout"] = REMOTE_TIMEOUT
    return out


def split_keys(raw):
    return list(dict.fromkeys(k.strip() for k in (raw or "").split(",") if k.strip()))


def _key_id(key):
    """A key's fingerprint for the record of resting keys: the key itself is never stored."""
    import hashlib
    return hashlib.sha256(key.encode()).hexdigest()[:12]


def key_resting(key):
    import time
    from . import db
    try:
        until = db.cache_get(f"aikey:rest:{_key_id(key)}", 10 ** 9)
    except Exception:  # a database not set up yet: no key is resting
        return False
    return bool(until) and time.time() < until


def rest_key(key, seconds):
    """Put a key aside after a rate limit, for as long as the provider said (at least a minute)."""
    import time
    from . import db
    db.cache_set(f"aikey:rest:{_key_id(key)}", time.time() + max(60.0, float(seconds or 0)))


def is_limit(status, text):
    """A refusal that another key could get past: a rate limit, or Groq's 'blocked at the organization level',
    which it sent once the day's allowance was used up."""
    return status == 429 or (status == 403 and "blocked at the organization level" in (text or ""))


def switch_key(c, wait):
    """After a limit: rest the key in use and return the next one ready, or None when every key is resting."""
    if c.get("key"):
        rest_key(c["key"], wait if wait else (3600 if len(c.get("keys") or []) > 1 else 60))
    nxt = next((k for k in c.get("keys") or [] if k != c.get("key") and not key_resting(k)), None)
    if nxt:
        c["key"] = nxt
    return nxt


def available():
    c = config()
    return c["provider"] != "none" and not c["problem"]


def describe():
    """For the sidebar: which provider and model, or why there's none. Never includes the key."""
    c = config()
    return {"on": available(), "provider": c["provider"], "server": c["server"], "model": c["model"], "thinking": c["thinking"], "problem": c["problem"]}


def clean(text):
    """A model's reply without reasoning blocks (<think>...</think>, used by some local models)."""
    text = re.sub(r"<think>.*?(?:</think>|$)", "", text or "", flags=re.S | re.I)
    # gpt-oss marks where a fact came from with its own references ("【get_stock†L31-L33】"), meaningless to a reader
    text = re.sub(r"\s?【[^】\n]{0,80}】", "", text)
    return text.strip()


def complete(user, system=SYSTEM, max_tokens=900, temperature=0, effort=None):
    """One reply. `effort` lowers the reasoning for a simple task ("low"), where the model reasons at all: it's
    left alone when thinking is off or the server's default."""
    c = config()
    if not available():
        raise RuntimeError(c["problem"] or "No AI provider is set up.")
    if c["provider"] == "anthropic":
        while True:
            r = httpx.post(
                f"{c['base']}/messages",
                headers={"x-api-key": c["key"], "anthropic-version": "2023-06-01", "content-type": "application/json"},
                json={"model": c["model"], "max_tokens": max_tokens, "temperature": temperature, "system": system, "messages": [{"role": "user", "content": user}]},
                timeout=c["timeout"],
            )
            if not (is_limit(r.status_code, r.text) and switch_key(c, _retry_after(r))):
                break
        _raise_plain(r)
        text = "".join(b.get("text", "") for b in r.json().get("content", []) if b.get("type") == "text")
    else:
        headers = {"content-type": "application/json", "X-Title": "ClearYield"}
        body = {"model": c["model"], "max_tokens": max_tokens, "temperature": temperature, "stream": False,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        if c["thinking"] == "off":
            body["reasoning_effort"] = "none"  # sent only when asked for, since not every server knows it
        elif c["thinking"] in ("low", "medium", "high"):
            body["reasoning_effort"] = c["thinking"]
        if c["thinking"] not in ("off", "default"):
            body["max_tokens"] = max_tokens * THINKING_ROOM  # reasoning counts against the allowance on most servers
            if effort:
                body["reasoning_effort"] = effort
        while True:
            if c["key"]:  # Ollama and LM Studio need none
                headers["authorization"] = f"Bearer {c['key']}"
            r = httpx.post(f"{c['base']}/chat/completions", headers=headers, timeout=c["timeout"], json=body)
            if not (is_limit(r.status_code, r.text) and switch_key(c, _retry_after(r))):
                break
        _raise_plain(r)
        text = ((r.json().get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    text = clean(text)
    if not text:
        raise RuntimeError("The model returned an empty reply.")
    return text


def _raise_plain(r):
    """A refused call as a sentence for the investor: no plan names, keys or token counts."""
    if r.status_code < 400:
        return
    if r.status_code == 429 or is_limit(r.status_code, r.text):
        day = re.search(r"per day|\bTPD\b|\bRPD\b", r.text or "")
        raise RuntimeError("The AI has done as much as it can for today. Try again later." if day else "The AI is busy right now. Try again in about a minute.")
    if r.status_code == 413 or re.search(r"too large|reduce the length|context length", r.text or "", re.I):
        raise RuntimeError("That was more than the AI takes at once. Try a narrower question.")
    r.raise_for_status()


def plain_error(e):
    """An error as a short sentence: a refusal's own words, or what kind of failure it was."""
    if isinstance(e, httpx.TimeoutException):
        return "the AI didn't answer in time."
    if isinstance(e, httpx.HTTPStatusError):
        return f"the AI service refused the request ({e.response.status_code})."
    return (str(e) or type(e).__name__)[:200]


def _retry_after(r):
    """Seconds until a limited key can be used again, from retry-after ('1320', '22m0s') if given."""
    v = r.headers.get("retry-after") or ""
    total = 0.0
    for num, unit in re.findall(r"([\d.]+)(ms|m|s|h)?", v):
        total += float(num) * {"ms": 0.001, "m": 60, "h": 3600}.get(unit, 1)
    return total


def _pct(v):
    return "n/a" if v is None else f"{v:+.1%}"


def rule_brief(ctx):
    """Deterministic summary used when no API key is configured (or the API call fails)."""
    sc, st, inf = ctx["scores"], ctx["stats"], ctx["info"]
    fac = sc["factors"]
    ranked = sorted([(k, v) for k, v in fac.items() if v is not None], key=lambda kv: -kv[1])
    lines = [f"**{inf.get('name')} ({ctx['ticker']})** - composite score {sc['composite']} ({sc['stance']})."]
    if ranked:
        lines.append(f"Strongest factor: {ranked[0][0]} ({ranked[0][1]:.0f}); weakest: {ranked[-1][0]} ({ranked[-1][1]:.0f}).")
    lines.append(f"Returns: 1M {_pct(st.get('ret1m'))}, 3M {_pct(st.get('ret3m'))}, 1Y {_pct(st.get('ret1y'))}; "
                 f"volatility {_pct(st.get('vol1y')).lstrip('+')}, 1Y max drawdown {_pct(st.get('maxDD1y'))}.")
    pos = [s["text"] for s in sc["signals"] if s["tone"] > 0]
    neg = [s["text"] for s in sc["signals"] if s["tone"] < 0]
    if pos:
        lines.append("**Supportive:** " + " ".join(pos))
    if neg:
        lines.append("**Cautionary:** " + " ".join(neg))
    lines.append("_Written from the app's own rules: the AI didn't answer this time, so try again later._" if available()
                 else "_Rule-based summary. Set up an AI provider in .env (see .env.example) for AI-written analysis._")
    return "\n\n".join(lines)


# ---------------------------------------------------------------- the brief's data, written for a reader
# Every figure goes to the model already in its unit ("142.1%", "38.1x", "4.98T USD"), with what it means. Raw values
# like 1.4213 for a return on equity get misread, and the checker below reads this same text, so the model and the
# check always agree on what the data says.

def _f_pct(v, d=1):
    return None if v is None else f"{v * 100:.{d}f}%"


def _f_x(v, d=1):
    return None if v is None else f"{v:.{d}f}x"


def _f_money(v, cur):
    if v is None:
        return None
    for div, unit in ((1e12, "T"), (1e9, "B"), (1e6, "M")):
        if abs(v) >= div:
            return f"{v / div:.2f}{unit} {cur}"
    return f"{v:,.2f} {cur}"


def _f_num(v, d=2):
    return None if v is None else f"{v:.{d}f}"


COMPANY_WORDS = {"inc", "inc.", "corp", "corp.", "corporation", "company", "co", "co.", "ltd", "ltd.", "limited", "plc", "group", "holdings",
                 "holding", "ag", "se", "sa", "s.a.", "nv", "n.v.", "spa", "s.p.a.", "the", "class", "a", "b", "&", "and", "q.p.s.c.", "(q.p.s.c.)", "pjsc", "psc"}
GENERIC_WORDS = {"saudi", "qatar", "qatari", "national", "bank", "first", "general", "american", "united", "international", "global", "emirates",
                 "dubai", "abu", "al", "royal", "state", "street", "vanguard", "ishares", "spdr", "invesco", "etf", "trust", "fund", "index"}


def relevant_headlines(news, ticker, name, limit=8):
    """Headlines that name the company or its symbol. Yahoo's feed for a stock also carries general market stories,
    and a model will happily read an unrelated headline as news about this company."""
    root = ticker.split(".")[0].split("-")[0].upper()
    words = [w for w in re.findall(r"[A-Za-z][A-Za-z'.&-]*", name or "") if w.lower() not in COMPANY_WORDS]
    names = [" ".join(words)] if len(words) > 1 else []
    names += [w for w in words[:1] if len(w) >= 4 and w.lower() not in GENERIC_WORDS]
    out = []
    for n in news or []:
        text = f"{n.get('title', '')} {n.get('summary', '')}"
        if (len(root) >= 2 and re.search(rf"(?<![A-Za-z]){re.escape(root)}(?![A-Za-z])", text)) or any(re.search(rf"\b{re.escape(x)}\b", text, re.I) for x in names if x):
            out.append(n)
    return out[:limit]


SCORE_KEY = ("Scores run from 0 to 100, and higher is always better. Value: higher means cheaper. Quality: higher means more "
             "profitable and sounder. Growth: higher means faster growth. Momentum: higher means a stronger price trend. Calm: "
             "higher means calmer, so LOWER risk. Stance bands: 70+ Strong, 58+ Favorable, 45+ Neutral, 35+ Caution, below 35 Weak.")


def is_financial(info):
    """A bank, insurer, broker or asset manager: cash flow, debt and margins don't mean for it what they mean elsewhere."""
    from .scoring import FIN_WORDS
    return is_bank(info) or any(w in (info.get("industry") or "").lower() for w in FIN_WORDS)


def is_bank(info):
    """Yahoo files banks under industries such as "Banks - Diversified" and "Banks - Regional"."""
    return "bank" in (info.get("industry") or "").lower()


def _basis_lines(basis):
    """With value, quality and growth scored within the sector (Settings), what that means and the fixed-threshold
    scores beside, so the model doesn't read a sector rank as the fixed scale or the other way round."""
    if not basis or basis.get("kind") != "sector":
        return {}
    if basis.get("pending"):
        return {"How value, quality and growth are scored": "on the fixed thresholds for now (the sector table is being prepared)"}
    out = {"How value, quality and growth are scored": f"within the sector ({basis['sector']}): the share of the other {basis['sector']} stocks in the app's list "
           "whose score on the fixed thresholds this one beats, times 100; momentum and calm stay on the fixed thresholds"}
    for f, w in (basis.get("within") or {}).items():
        out[f"{f.capitalize()} factor on the fixed thresholds"] = f"{w['fixed']:.1f} out of 100" + ("" if w["beats"] is not None else f" (used as is: only {w['of']} other {basis['sector']} stocks have this score)")
    if basis.get("fixedComposite") is not None:
        out["Composite on the fixed thresholds"] = f"{basis['fixedComposite']:.1f} out of 100"
    return out


def brief_data(ctx):
    """The facts given to the model, grouped and labelled, each with its unit. Missing figures are left out rather
    than sent as null, so the model has nothing to guess about."""
    from . import scoring
    from .data import main_unit
    i, st, sc = ctx["info"], ctx["stats"], ctx["scores"]
    cur, fin_cur = i.get("currency") or "", i.get("financialCurrency") or i.get("currency") or ""
    price = ctx.get("price")
    target = i.get("targetMeanPrice")
    # A figure worked out from the annual statements, where Yahoo had none, says so (insights.fill_from_statements)
    yrs = i.get("statementYears") or {}
    from_sheet = lambda label, k: label if k not in yrs else f"{label}, no debt reported" if yrs[k] == "no debt" else f"{label}, from the {yrs[k]} annual statements"  # noqa: E731
    fcf_label = f"Free cash flow, {yrs['freeCashflow']} annual statement" if "freeCashflow" in yrs else "Free cash flow, last 12 months"
    groups = {
        "Company": {"Name": i.get("name"), "Symbol": ctx["ticker"], "Asset class": i.get("assetClass"), "Sector": i.get("sector"),
                    "Industry": i.get("industry"), "Region": i.get("region"), "Quote currency": cur,
                    # Yahoo gives it in the main unit (pounds, dinars) even for a stock quoted in pence or fils
                    "Market capitalisation": _f_money(i.get("marketCap"), main_unit(cur))},
        "Price": {"Last price": _f_money(price, cur) if price is not None else None,
                  "Analysts' mean target price": _f_money(target, cur),
                  "Target vs last price": _f_pct(target / price - 1) if target and price else None,
                  "Analyst consensus": i.get("recommendationKey"),
                  "Number of analysts": int(i["numberOfAnalystOpinions"]) if i.get("numberOfAnalystOpinions") else None},
        "Valuation": {"P/E, trailing 12 months": _f_x(i.get("trailingPE")), "P/E, forward": _f_x(i.get("forwardPE")),
                      "Price to book": _f_x(i.get("priceToBook")), "EV to EBITDA": _f_x(i.get("enterpriseToEbitda")),
                      # how Yahoo's earnings figures were checked (a split it hadn't applied, a currency it mixed, a P/E left out)
                      "Note on the earnings figures": i.get("forwardNote")},
        "Profitability and balance sheet": {"Return on equity": _f_pct(i.get("returnOnEquity")), "Operating margin": _f_pct(i.get("operatingMargins")),
                                            "Net margin": _f_pct(i.get("profitMargins")), from_sheet("Debt to equity", "debtToEquity"): _f_x(i.get("debtToEquity"), 2),
                                            from_sheet("Current ratio", "currentRatio"): _f_x(i.get("currentRatio"), 2), fcf_label: _f_money(i.get("freeCashflow"), fin_cur)},
        # Several years first, as the growth score uses; the latest quarter separately, so a one-quarter swing isn't
        # read as the trend
        "Growth": {"Revenue growth a year, over 3 years": _f_pct(i.get("revenueGrowth3y")), "Net income growth a year, over 3 years": _f_pct(i.get("earningsGrowth3y")),
                   "Revenue growth, latest quarter vs a year before": _f_pct(i.get("revenueGrowth")),
                   "Earnings growth, latest quarter vs a year before": _f_pct(i.get("earningsGrowth"))},
        "Dividend": {"Dividend yield, paid over the past year": _f_pct(i.get("dividendYield"), 2), "Payout ratio": _f_pct(i.get("payoutRatio")),
                     "Note on the dividend": i.get("dividendNote")},
        "Price performance and risk": {"Return, 1 month": _f_pct(st.get("ret1m")), "Return, 3 months": _f_pct(st.get("ret3m")),
                                       "Return, year to date": _f_pct(st.get("ytd")), "Return, 1 year": _f_pct(st.get("ret1y")),
                                       "Annual growth rate, 5 years": _f_pct(st.get("ret5yCagr")), "Volatility, 1 year (annualised)": _f_pct(st.get("vol1y")),
                                       "Largest fall from a peak, 1 year": _f_pct(st.get("maxDD1y")), "Sharpe ratio, 1 year": _f_num(st.get("sharpe1y")),
                                       # Said what it is: a model called a week's rise "self-driven" from a negative beta
                                       "Beta (how the price moved with a US market index over years; it doesn't explain a single day's or week's move)": _f_num(i.get("beta"))},
        "ClearYield scores": {"Composite": f"{sc['composite']:.1f} out of 100" if sc.get("composite") is not None else "not scored",
                              "Stance": sc.get("stance"),
                              **{f"{scoring.factor_name(k).capitalize()} factor": (f"{v:.1f} out of 100" if v is not None else "doesn't apply or no data") for k, v in sc["factors"].items()},
                              **_basis_lines(sc.get("basis"))},
    }
    out = {g: {k: v for k, v in rows.items() if v not in (None, "")} for g, rows in groups.items()}
    out["What the scores mean"] = SCORE_KEY
    out["Signals found by ClearYield"] = [s["text"] for s in sc.get("signals") or []]
    # A bank's free cash flow swings with its deposits and loans, and its debt is what it lends from, so neither says
    # much about it: they're left out, and the model is told why, instead of reading them as warning signs
    bank = is_bank(i)
    if is_financial(i) and not bank:
        for k in ("Debt to equity", "Current ratio", "Operating margin", "Net margin", fcf_label):
            out.get("Profitability and balance sheet", {}).pop(k, None)
        out.get("Valuation", {}).pop("EV/EBITDA", None)
        out["Note on insurers, brokers and asset managers"] = (
            "Free cash flow, EV/EBITDA, margins, debt to equity and the current ratio are left out: the company holds its "
            "customers' money, so they don't measure its health or price. Judge it on P/E, price to book, return on equity, growth and price behaviour.")
    if bank:
        for k in ("Debt to equity", "Current ratio", "Free cash flow, last 12 months"):
            out.get("Profitability and balance sheet", {}).pop(k, None)
        out["Note on banks"] = ("This is a bank. Free cash flow, debt to equity and the current ratio are left out: a bank's cash "
                                "flow moves with its deposits and loans, and deposits and borrowing are what it lends from, so they "
                                "don't measure its health. Judge it on profitability, valuation, growth and price behaviour.")
    fields = (("Revenue", "revenue"), ("Net income", "netIncome")) + (() if is_financial(i) else (("Free cash flow", "fcf"),))
    fin = [{"Year": r["year"], **{k: _f_money(r.get(src), fin_cur) for k, src in fields if r.get(src) is not None}}
           for r in ctx.get("financials") or []]
    if fin:
        out["Annual accounts, oldest first"] = fin
    heads = relevant_headlines(ctx.get("news"), ctx["ticker"], i.get("name"))
    out["Recent headlines naming the company"] = [f"{(n.get('time') or '')[:10]} {n.get('publisher') or ''}: {n['title']}".strip() for n in heads] or \
        "None of the recent headlines name the company."
    return {k: v for k, v in out.items() if v}


# No real-looking numbers in here: a small model copied an example figure from an earlier version into a brief about another asset
BRIEF_RULES = (
    "Rules: use only the facts in DATA. Write every figure exactly as DATA gives it, keeping its unit (a percentage stays a "
    "percentage, a multiple stays a multiple); you may round, but never convert units or calculate new figures. Don't "
    "compare with history, peers or averages unless DATA gives that comparison. If something isn't in DATA, say it isn't available "
    "rather than guessing. Read the scores with the key in DATA: a high calm score means a steady price, so LOW risk. Only discuss headlines listed in DATA. "
    "In What would change the view, describe triggers in words or by the figures in DATA. Don't invent price levels, "
    "thresholds or target multiples: every number you write must appear in DATA.")


# ---------------------------------------------------------------- checking the brief's figures against the data
_NUM = re.compile(r"(?<![\w.])([-+−]?)(?:[$€£]\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?(%|pp\b|percentage points?\b|x\b|×|times\b|bn\b|[TBMk]\b|trillion\b|billion\b|million\b|thousand\b)?", re.I)
_SCALE = {"t": 1e12, "trillion": 1e12, "b": 1e9, "bn": 1e9, "billion": 1e9, "m": 1e6, "million": 1e6, "k": 1e3, "thousand": 1e3}
# Numbers that are names or periods, not figures: "S&P 500", "50-day", "12-1 month", dates, list markers
# An index's name with its number ("S&P 500", "Nikkei 225"), but not a level written after the name ("Nasdaq 24,579.43")
_NOT_FIGURES = re.compile(r"\b(?:S&P|Nasdaq|Russell|FTSE|Stoxx|Euro Stoxx|DAX|Dow|Nikkei|MSCI ACWI|ACWI)[ -]?\d+\b(?![.,]\d)|\b\d{4}-\d{2}-\d{2}\b|"
                          r"\b\d+(?:-\d+)?[ -](?:day|days|week|weeks|month|months|year|years|quarter|quarters)\b|\bQ[1-4]\b|^\s*\d+\.\s|"
                          # dates written with the month's name: "Oct 14", "14 October", "Jan 3, 2022"
                          r"\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b(?![.,]\d)|\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\b", re.I | re.M)


# Typographic dashes, minus signs and narrow spaces, which some models use ("50‑day", "‑1.0 %"), read as plain ones
_PLAIN = str.maketrans({**{c: "-" for c in "\u2010\u2011\u2012\u2013\u2014\u2212\ufe63\uff0d"}, **{c: " " for c in "\u00a0\u2007\u2009\u202f"}})


def _figures(text, at=None):
    """(value, unit, decimals, as written) for each figure in a text, with % / x / money scale as its unit. Given a
    list as `at`, each figure's position in the text is added to it (every step below keeps the text's length)."""
    out = []
    # A narrow or no-break space between digit groups is a thousands separator ("24 579.43", as some models write it)
    text = re.sub(r"(?<=\d)[    ](?=\d{3}(?!\d))", ",", text)
    for m in _NUM.finditer(_NOT_FIGURES.sub(lambda x: " " * len(x.group(0)), text.translate(_PLAIN))):
        sign, whole, frac, unit = m.groups()
        value = float(whole.replace(",", "") + ("." + frac if frac else "")) * (-1 if sign in ("-", "−") else 1)
        u = (unit or "").lower()
        u = "%" if u == "%" else "pp" if u.startswith("p") else "x" if u in ("x", "×", "times") else "money" if u in _SCALE else ""
        if u == "money":
            value *= _SCALE[unit.lower()]
        out.append((value, u, len(frac or ""), m.group(0).strip()))
        if at is not None:
            at.append(m.start())
    return out


NEAR = 200  # characters: a figure worked out from others is written next to them ("5.6%, so core is 94.4%")


def _near(text, a, b):
    """Two positions on the same line, or close together outside a table (a table's rows are separate facts)."""
    lo, hi = sorted((a, b))
    if "\n" not in text[lo:hi]:
        return True
    line = lambda i: text[text.rfind("\n", 0, i) + 1:].lstrip()[:1]
    return hi - lo <= NEAR and "|" not in (line(lo), line(hi))


_QUOTE = re.compile(r"[“\"‘«]([^”\"’»\n]{20,400})[”\"’»]")  # straight, curly double and single, guillemets


def _words(s):
    return " ".join(re.findall(r"[a-z0-9]+", (s or "").lower()))


def check_quotes(text, facts):
    """Quoted passages (20+ characters) that aren't in the sources word for word. A model asked for news rewrote a
    headline in its own words and kept the quotation marks. Punctuation and case are ignored, and a quote joining a
    headline to its summary with a dash or an ellipsis is checked part by part."""
    hay, bad = _words(facts), []
    for q in _QUOTE.findall(text or ""):
        parts = [p for p in re.split(r"\s[–—-]\s|…|\.\.\.", q) if len(_words(p).split()) >= 3]
        if parts and not all(_words(p) in hay for p in parts):
            bad.append(q.strip())
    return list(dict.fromkeys(bad))


def check_figures(text, facts):
    """Which figures in the brief can be found in the data, allowing for rounding. A figure must match one with the same
    unit (a ROE of 142.1% doesn't make "1.42" right); a bare number may match any. Years and small counts are skipped."""
    known = _figures(facts)
    checked, unmatched, verified, wrong_way = 0, [], [], []
    at = []
    for n, (value, unit, dec, written) in enumerate(_figures(text, at)):
        skip = not unit and (1900 <= value <= 2100 and dec == 0 or (abs(value) <= 12 and dec == 0))  # a year, or a count like "3 risks"
        if unit == "money" and re.fullmatch(r"\d{1,2}\s?m", written):  # "12 m" in "cash flow (12 m)" is twelve months, not 12 million
            continue
        if not skip:
            checked += 1
        scale = 1e12 if abs(value) >= 1e12 else 1e9 if abs(value) >= 1e9 else 1e6 if abs(value) >= 1e6 else 1e3 if abs(value) >= 1e3 and unit == "money" else 1

        def same(k):
            # Rounded to the coarser of the two precisions, and without the sign, since "fell 13.8%" is how -13.8% reads
            kv, ku, kdec, _ = k
            # An amount written with a scale ("8.5k") may match one written in full ("8,454.00 EUR")
            if unit and ku != unit and not (unit == "money" and ku == "") and not (unit == "pp" and ku == "%"):
                return False
            tol = 0.5 * 10 ** -min(dec, kdec) * (scale if unit == "money" else 1) + 1e-9
            return abs(abs(value) - abs(kv)) <= tol
        found = any(same(k) for k in known)
        if found and unit in ("%", "pp") and value > 0:
            # "rose 6.6%" when the data has the figure only as -6.6%: the right number in the wrong direction
            says = _direction(text, at[n], len(written))
            signs = {k[0] > 0 for k in known if same(k) and k[0]}
            if says and signs and signs == {says == "down"}:
                wrong_way.append({"figure": written, "says": says, "data": "positive" if says == "down" else "negative"})
                unmatched.append(((value, unit, dec, written), at[n]))
                continue
            # "returned 31.9%" when the data has only -31.9%: a lost minus sign, with no word saying it fell
            if not says and signs == {False} and not written.lstrip().startswith(("-", "−")) and not _said_down(text, at[n], len(written)):
                wrong_way.append({"figure": written, "says": "up (no minus sign, nothing saying it fell)", "data": "negative"})
                unmatched.append(((value, unit, dec, written), at[n]))
                continue
        if found:
            verified.append(((value, unit, dec, written), at[n]))  # a part a worked-out figure may use, even one not checked ("2,000")
        elif not skip:
            unmatched.append(((value, unit, dec, written), at[n]))
    # A figure not in the data may still be right: worked out from figures the answer itself states and that are in the
    # data ("35,816.51 = 33,816.51 + 2,000", "94% = 100% - 6%"). Only those count as the parts, so a coincidence among
    # all the data's numbers can't pass off a slip like "7 + 31 = 40" as worked out; and only those written near it,
    # since among forty figures across an answer two unrelated ones multiplied to an invented fund cost ("10.1% of 2.2%").
    derived, still = [], []
    wrong = {w["figure"] for w in wrong_way}
    for fig, pos in unmatched:
        how = None if fig[3] in wrong else _worked_out(fig, [f for f, p in verified if _near(text, pos, p)])
        (derived if how else still).append((fig[3], how))
    return {"checked": checked, "unmatched": list(dict.fromkeys(w for w, _ in still)),
            "derived": [{"figure": w, "how": h} for w, h in dict(derived).items()], "direction": wrong_way}


_UP = r"rose|rise[sn]?|rising|gain(?:ed|s)?|up|increas(?:ed|es|e)|climb(?:ed|s)?|jump(?:ed|s)?|grew|grow(?:s|n)?|higher|rall(?:ied|ies|y)|surg(?:ed|es|e)|advanc(?:ed|es)"
_DOWN = r"fell|fall(?:s|en)?|falling|drop(?:ped|s)?|down|declin(?:ed|es|e)|lost|los(?:s|es)|lower|slid|slip(?:ped|s)?|sank|sink|plung(?:ed|es|e)|tumbl(?:ed|es)|shed"


def _direction(text, pos, length):
    """'up' or 'down' when the words right before a figure ("rose 6.6%", "down 6.6%") or right after it ("a 6.6% drop")
    say which way it went, within its sentence; None otherwise."""
    before = re.split(r"[.;:\n|]", text[max(0, pos - 30):pos])[-1].lower()
    after = re.split(r"[.;:\n|,]", text[pos + length:pos + length + 14])[0].lower()
    for words, way in ((_UP, "up"), (_DOWN, "down")):
        if re.search(rf"\b(?:{words})\b(?:\s+(?:by|of|about|nearly|almost|around|some|roughly|over|more than))?\s*[\u2248~]?\s*$", before):
            return way
    for words, way in ((r"gain|rise|jump|increase|climb|rally|surge|advance", "up"), (r"drop|fall|decline|loss|slide|plunge|slip", "down")):
        if re.match(rf"\s*(?:{words})", after):
            return way
    return None


_DOWN_CONTEXT = re.compile(r"\b(?:drawdown|draw-down|drop\w*|fall\w*|fell|declin\w*|loss(?:es)?|lost|los(?:e|ing)|down\w*|below|negative|lower\w*|"
                           r"underperform\w*|lag\w*|trail\w*|minus|deficit|short of|off (?:its|the|their)|under|slid\w*|slip\w*|sank|sink\w*|"
                           r"plung\w*|tumbl\w*|shed\w*|cut\w*|weak\w*|red|"
                           # neutral words give a size, not a direction ("moved 6.6%", "swung", "differs by"): nothing claimed to rise
                           r"mov\w*|swung|swing\w*|chang\w*|vari\w*|volatil\w*|range|spread|gap|differ\w*|apart|magnitude)\b")


def _said_down(text, pos, length):
    """Whether the figure's sentence (its table row, in a table) says anywhere that it's a fall or a shortfall
    ("a 53.7% drawdown", "below its high by 8%", "Max drop | 12%"), so a figure written without its minus sign is fine."""
    start = max(text.rfind("\n", 0, pos), max(text.rfind(c, 0, pos) for c in ".;") if "|" not in text[text.rfind("\n", 0, pos) + 1:pos] else -1)
    end = min([i for i in (text.find("\n", pos), text.find(". ", pos)) if i != -1] or [len(text)])
    line_start = text.rfind("\n", 0, pos) + 1
    if text[line_start:pos].lstrip().startswith("|"):  # a table row: its column header says what the figure is
        col = text[line_start:pos].count("|") - 1
        header = next((h for h in reversed(text[:line_start].split("\n")) if h.strip().startswith("|") and not set(h.strip()) <= set("|-: ")), "")
        head = header.split("|")[col + 1] if header.count("|") > col + 1 else ""
        return bool(_DOWN_CONTEXT.search((head + " " + text[line_start:end]).lower()))
    return bool(_DOWN_CONTEXT.search(text[start + 1:end].lower()))


def _worked_out(fig, parts):
    """How `fig` follows from two of `parts` (or one and 100), within its rounding, or None."""
    value, unit, dec, _ = fig
    target = abs(value)
    scale = 1e12 if target >= 1e12 else 1e9 if target >= 1e9 else 1e6 if target >= 1e6 else 1e3 if target >= 1e3 and unit == "money" else 1
    tol = 0.5 * 10 ** -dec * scale + 1e-9
    near = lambda x: abs(abs(x) - target) <= max(tol, target * 1e-4)
    # The parts keep their signs as written: "12.3%" and "-4.5%" are 16.8 points apart, not 7.8 (dropping the signs let
    # a wrong gap pass as worked out); a sum only of parts on the same side of zero
    vals = list({(p[0], p[3], p[1]) for p in parts if p[0]})[:40]
    for i, (a, wa, ua) in enumerate(vals):
        if unit == "%" and ua == "%" and near(100 - a):
            return f"100% − {wa}"
        for b, wb, ub in vals[i + 1:] + vals[:i]:
            # a sum or a difference keeps the unit: percentages from percentages, amounts from amounts; a gap between
            # two percentages may be written in percentage points
            keeps = ua == ub and (ua == unit or {ua, unit} <= {"", "money"} or (unit == "pp" and ua == "%"))
            if keeps and unit != "pp" and (a > 0) == (b > 0) and near(a + b):
                return f"{wa} + {wb}"
            if keeps and near(a - b):
                return f"{wa} − {wb}" if a >= b else f"{wb} − {wa}"
            # a share or a change is of amounts, not of percentages ("from 10.1% to 8%" isn't a figure anyone writes)
            if b and unit == "%" and "%" not in (ua, ub) and near(a / b * 100):
                return f"{wa} as a share of {wb}"
            if b and unit == "%" and "%" not in (ua, ub) and near((a / b - 1) * 100):
                return f"change from {wb} to {wa}"
            if (ua == "%") != (ub == "%") and near(a * b / 100):  # a percentage of an amount
                return f"{wa} of {wb}"
            if b and unit != "%" and near(a / b):
                return f"{wa} ÷ {wb}"
            if unit != "%" and near(a * b):
                return f"{wa} × {wb}"
    return None


def check_brief(text, facts):
    """The figure check, with the triggers kept apart. Levels a model suggests for what would change the view
    ("if growth falls below 10%") aren't claims about the data, so they're listed as its own suggestions rather than
    as figures missing from the data. Every other figure must be found in the data."""
    m = re.search(r"what would change the view", text, re.I)
    claims, triggers = (text[:m.start()], text[m.start():]) if m else (text, "")
    a, b = check_figures(claims, facts), check_figures(triggers, facts)
    return {"checked": a["checked"] + b["checked"], "unmatched": a["unmatched"], "suggested": b["unmatched"], "derived": a["derived"] + b["derived"]}


def brief(ctx):
    if not available():
        return {"source": "rules", "text": rule_brief(ctx)}
    facts = json.dumps(brief_data(ctx), ensure_ascii=False, indent=1)
    import datetime as dt
    prompt = (f"(Today is {dt.date.today():%A %d %B %Y}.) "
              "Write a research brief for this asset in markdown with these sections: **Snapshot** (2 sentences), "
              "**Bull case** (3 bullets), **Bear case** (3 bullets), **What the numbers say** (valuation, quality, momentum, calm), "
              "**News read**, **What would change the view** (2-3 triggers). Max ~300 words.\n\n" + BRIEF_RULES + "\n\nDATA:\n" + facts)
    c = config()
    try:
        text = complete(prompt)
        links = sorted({u.rstrip(".,;") for u in re.findall(r"""https?://[^\s"'<>\\]]+""", facts)})  # the only links the brief may keep
        return {"source": "ai", "text": text, "by": f"{c['model']} via {c['server']}", "check": {**check_brief(text, facts), "quotes": check_quotes(text, facts)},
                "sources": links}
    except httpx.TimeoutException:
        return {"source": "rules", "text": rule_brief(ctx) + f"\n\n_(The AI model didn't answer within {c['timeout']:g} seconds.)_"}
    except Exception as e:
        return {"source": "rules", "text": rule_brief(ctx) + f"\n\n_(The AI brief isn't available: {plain_error(e)})_"}


# ---------------------------------------------------------------- natural-language screener
FILTER_SPEC = {
    "markets": "list of any of North America, Europe, Latin America, Middle East & Africa, Asia-Pacific, ETFs, Crypto",
    "countries": "list of countries within those, e.g. United States, Japan, Qatar, Saudi Arabia, UAE (the Gulf is Qatar, Saudi Arabia, UAE, Kuwait)",
    "max_pe": "number", "min_div_yield": "fraction e.g. 0.03", "min_rev_growth": "fraction", "max_de": "number (x)",
    "min_roe": "fraction", "min_score": "0-100", "min_momentum": "0-100 momentum factor score", "max_vol": "fraction annual volatility",
    "min_value": "0-100 value factor score", "min_quality": "0-100", "min_growth": "0-100 growth factor score", "min_risk": "0-100 calm factor score (higher = calmer)",
    "min_mcap": "market cap in US dollars, e.g. 10000000000", "max_mcap": "market cap in US dollars", "max_pb": "price to book (x)",
    "min_rsi": "0-100", "max_rsi": "0-100", "min_ret1y": "past-year return as a fraction, may be negative", "max_ret1y": "fraction, may be negative",
    "min_ytd": "return since 1 January as a fraction", "max_ytd": "fraction", "min_off_high": "fraction below the 52-week high, e.g. 0.3",
    "max_off_high": "fraction below the 52-week high", "max_above_low": "fraction above the 52-week low", "beat_market": "true: past-year return above the world index",
    "sort": "one of composite, value, quality, growth, momentum, risk, divYield, size, return",
    "sector": "one of Technology, Financial Services, Energy, Healthcare, Utilities, Real Estate, Industrials, Communication Services, Basic Materials, Consumer Defensive, Consumer Cyclical",
    "exclude_sector": "a sector from the same list that the request rules out, e.g. 'not tech'",
    "industries": "list of exact industry names from INDUSTRIES below, when the request names an industry narrower than a sector (insurers, chipmakers, luxury)",
    "exclude_industries": "list of exact industry names the request rules out",
}
# What vague words mean in this app. The model is told, so it reads them the same way as the rules, and where the
# rules found a value it stands: a model left to choose picks its own, often stricter, limits and empties the screen.
MEANINGS = ("cheap/undervalued/value: max_pe 18. low debt: max_de 0.5. profitable/quality: min_roe 0.12. dividend/income: "
            "min_div_yield 0.025. growth/growing: min_rev_growth 0.10. momentum/trending: min_momentum 60. low volatility/low "
            "risk/safe/defensive/steady/stable/quiet: max_vol 0.25 (these words describe risk, not a sector). mega cap: "
            "min_mcap 200e9. large cap/big/blue chip: min_mcap 10e9. mid cap: min_mcap 2e9 and max_mcap 10e9. small cap: "
            "max_mcap 2e9. oversold: max_rsi 30. overbought: min_rsi 70. near the 52-week high: max_off_high 0.05. near the "
            "52-week low: max_above_low 0.1. beaten down: min_off_high 0.25. below book value: max_pb 1. beat the market: "
            "beat_market true. doubled over the past year: min_ret1y 1. largest: sort size. Only set a sector when the "
            "request names an industry. Only set countries when the request names a country or the Gulf (the Middle East is "
            "the region, not the Gulf). Use a number the request gives in place of these. Set only what the request asks "
            "for: never add a limit of your own (a market cap, a country, a score) to stand for a word with no meaning here; "
            "put that word under unread instead.")

# Regions, and the funds and crypto groups, as the Screener's markets
MARKET_WORDS = {"North America": ["north america", "north american"], "Europe": ["europe", "european", "eu"],
                "Latin America": ["latin america", "latin american", "latam", "south america", "south american"],
                "Middle East & Africa": ["middle east", "mea", "africa", "african"],
                "Asia-Pacific": ["asia", "asian", "asia-pacific", "apac"],
                "ETFs": ["etf", "etfs"], "Crypto": ["crypto", "cryptocurrency", "bitcoin"]}
# Countries, as a filter within the regions. "China" reads as Hong Kong, where the big Chinese companies in the list
# are listed. The Gulf is a group of countries.
COUNTRY_WORDS = {
    "United States": ["usa", "u.s.", "u.s", "american", "america"], "Canada": ["canada", "canadian"],
    "Brazil": ["brazil", "brazilian"], "Mexico": ["mexico", "mexican"], "Chile": ["chile", "chilean"],
    "Argentina": ["argentina", "argentine", "argentinian"], "Peru": ["peru", "peruvian"], "Colombia": ["colombia", "colombian"],
    "United Kingdom": ["uk", "u.k.", "british", "britain", "england"], "Germany": ["germany", "german"], "France": ["france", "french"],
    "Switzerland": ["switzerland", "swiss"], "Netherlands": ["netherlands", "dutch"], "Spain": ["spain", "spanish"],
    "Italy": ["italy", "italian"], "Denmark": ["denmark", "danish"], "Sweden": ["sweden", "swedish"], "Norway": ["norway", "norwegian"],
    "Finland": ["finland", "finnish"], "Belgium": ["belgium", "belgian"],
    "Qatar": ["qatar", "qatari"], "Saudi Arabia": ["saudi", "saudi arabia", "saudi arabian"], "UAE": ["uae", "dubai", "emirati", "emirates"],
    "Kuwait": ["kuwait", "kuwaiti"], "Israel": ["israel", "israeli"], "Turkey": ["turkey", "turkish", "turkiye"],
    "South Africa": ["south africa", "south african"],
    "Japan": ["japan", "japanese"], "Hong Kong": ["hong kong", "china", "chinese"], "India": ["india", "indian"],
    "South Korea": ["korea", "korean", "south korea"], "Taiwan": ["taiwan", "taiwanese"], "Australia": ["australia", "australian"],
    "Singapore": ["singapore", "singaporean"], "Indonesia": ["indonesia", "indonesian"],
}
GROUP_WORDS = {"Gulf": ["gulf", "gcc"]}
SECTOR_WORDS = {"Technology": ["tech", "technology", "software", "semiconductor", "semiconductors"],
                "Financial Services": ["bank", "banks", "financial", "financials"], "Energy": ["energy", "oil"],
                "Healthcare": ["health", "healthcare", "pharma"], "Utilities": ["utility", "utilities"],
                "Real Estate": ["reit", "reits", "property"], "Industrials": ["industrial", "industrials"],
                "Communication Services": ["telecom", "telecoms", "media"], "Basic Materials": ["materials", "mining"]}
# Everyday words for industries. Each key is part of Yahoo's industry names (universe.INDUSTRIES): "Insurance" is every
# kind of insurer, "Drug Manufacturers" both kinds of drug maker. Banks have their own rule below.
INDUSTRY_WORDS = {
    "Insurance": ["insurer", "insurers", "insurance", "insurance companies"], "Reinsurance": ["reinsurer", "reinsurers", "reinsurance"],
    "Asset Management": ["asset manager", "asset managers", "fund managers"], "Capital Markets": ["brokers", "brokerages"],
    "Credit Services": ["payments", "payment companies", "card networks", "credit card", "credit cards"],
    "Financial Data & Stock Exchanges": ["exchanges", "stock exchanges", "exchange operators"],
    "Semiconductor": ["semiconductor", "semiconductors", "chipmaker", "chipmakers", "chip makers", "chips", "chip stocks"],
    "Software": ["software", "saas"], "Information Technology Services": ["it services", "consultancies"],
    "Consumer Electronics": ["consumer electronics", "smartphone makers"], "Computer Hardware": ["hardware", "computer makers"],
    "Communication Equipment": ["networking equipment", "telecom equipment"],
    "Drug Manufacturers": ["drugmaker", "drugmakers", "drug makers", "pharma", "pharmaceutical", "pharmaceuticals", "big pharma"],
    "Biotechnology": ["biotech", "biotechs", "biotechnology"], "Medical Devices|Medical Instruments": ["medtech", "medical devices", "medical device makers"],
    "Healthcare Plans": ["health insurers", "managed care"],
    "Luxury Goods": ["luxury", "luxury brands", "luxury goods"], "Auto Manufacturers": ["carmaker", "carmakers", "car makers", "automakers", "auto makers", "autos", "car companies"],
    "Retail": ["retailer", "retailers", "retail"], "Internet Retail": ["e-commerce", "ecommerce", "online retailers"],
    "Restaurants": ["restaurants", "fast food"], "Travel Services": ["travel", "online travel"], "Leisure": ["leisure"],
    "Beverages": ["beverages", "drinks", "drinks makers"], "Brewers": ["brewers", "beer", "brewer"], "Wineries & Distilleries": ["spirits", "distillers", "wine"],
    "Tobacco": ["tobacco", "cigarette makers"], "Grocery Stores": ["grocers", "supermarkets", "grocery"], "Discount Stores": ["discount stores", "discounters"],
    "Packaged Foods": ["food companies", "packaged food", "food makers"], "Household & Personal Products": ["consumer staples brands", "household products", "personal care"],
    "Oil & Gas Integrated": ["oil majors", "integrated oil", "big oil"], "Oil & Gas E&P": ["oil producers", "e&p", "upstream"],
    "Oil & Gas Refining": ["refiners", "refining"], "Oil & Gas Midstream": ["pipelines", "midstream"], "Oil & Gas Equipment": ["oil services", "oilfield services"],
    "Thermal Coal": ["coal"], "Gold": ["gold miners", "gold", "gold stocks"], "Copper": ["copper"], "Steel": ["steel", "steelmakers"],
    "Aluminum": ["aluminium", "aluminum"], "Chemicals": ["chemicals", "chemical companies"], "Agricultural Inputs": ["fertilizer", "fertiliser", "fertilizers", "fertilisers"],
    "Aerospace & Defense": ["defense", "defence", "defense stocks", "defence stocks", "aerospace", "arms makers", "weapons", "weapons makers", "defense contractors", "defence contractors"],
    "Airlines": ["airlines", "airline"], "Airports": ["airports"], "Railroads": ["railroads", "railways", "rail"],
    "Marine Shipping": ["shipping", "shipping companies"], "Integrated Freight & Logistics": ["logistics", "freight", "parcel"],
    "Conglomerates": ["conglomerates"], "Engineering & Construction": ["construction", "engineering"],
    "Telecom Services": ["telecom", "telecoms", "telcos", "telecom operators", "mobile operators"],
    "Internet Content & Information": ["internet", "search engines", "social media"], "Electronic Gaming": ["video games", "gaming", "games"],
    "Entertainment": ["entertainment", "streaming"], "REIT": ["reit", "reits"], "Utilities - Regulated Water": ["water utilities"],
}
# Words the rules act on, and words that don't change a screen, so neither is reported as not understood
RULE_WORDS = {"banking", "strong", "fast", "high", "p/e", "pe", "ratio", "yield", "yielding", "dividend", "dividends", "income", "growth", "growing", "revenue", "cheap", "undervalued", "value",
              "low", "debt", "no", "profitable", "quality", "momentum", "trending", "uptrend", "vol", "volatility", "risk", "safe", "defensive", "steady", "stable", "quiet", "calm", "boring", "under", "below",
              "above", "over", "less", "than", "more", "at", "least", "most", "of", "us", "real", "estate", "middle", "east"}
FILLER_WORDS = {"stock", "stocks", "share", "shares", "company", "companies", "name", "names", "equities", "market", "markets", "listed", "with", "and", "or", "in",
                "the", "a", "an", "for", "from", "that", "have", "has", "is", "are", "me", "show", "find", "give", "get", "tell", "list", "best", "good", "great", "top", "style", "payers", "paying", "pay", "pays", "generous", "famous", "trading", "trades", "year", "years", "annually", "per"}


FRACTIONS = ("min_div_yield", "min_rev_growth", "min_roe", "max_vol", "min_off_high", "max_off_high", "max_above_low")
RETURNS = ("min_ret1y", "max_ret1y", "min_ytd", "max_ytd")  # shares that may be negative
SCORES = ("min_score", "min_momentum", "min_value", "min_quality", "min_growth", "min_risk", "min_rsi", "max_rsi")  # 0-100
NUMBERS = ("max_pe", "max_de", "max_pb", "min_mcap", "max_mcap")
SORTS = ("composite", "value", "quality", "growth", "momentum", "risk", "divYield", "size", "return")
SECTORS = [x.strip() for x in FILTER_SPEC["sector"].removeprefix("one of ").split(",")]


def _first_json_object(raw):
    """The first {...} in a reply, after removing reasoning blocks and markdown code fences. Small models often
    wrap JSON in ```json fences or add a sentence before or after it."""
    text = re.sub(r"```(?:json)?", "", clean(raw), flags=re.I)
    start = text.find("{")
    while start != -1:
        try:
            obj, _ = json.JSONDecoder().raw_decode(text[start:])
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
        start = text.find("{", start + 1)
    raise ValueError("no JSON object in the reply")


def _tidy_filters(raw):
    """Keep only what the screener understands, in its units. A small model may write 3 for a 3% yield, give
    numbers as text, or invent keys, so each value is checked rather than trusted."""
    out = {}
    for k in (*NUMBERS, *SCORES, *FRACTIONS, *RETURNS):
        v = raw.get(k)
        try:
            v = float(str(v).strip().rstrip("%")) if v not in (None, "", False, True) else None
        except ValueError:
            v = None
        if v is None or v != v or (v < 0 and k not in RETURNS) or (k in SCORES and v > 100):
            continue
        if (k in FRACTIONS and v > 1) or (k in RETURNS and abs(v) > 5):
            v = v / 100  # "3" or "3%" for a 3% yield
        if k == "max_de" and v > 10:
            v = v / 100  # Yahoo's percent style (150 for 1.5x): no company has a debt/equity of 150x to screen for
        if k in ("min_mcap", "max_mcap") and 0 < v < 1e6:
            v = v * 1e9  # "10" for $10bn: no listed company is worth under a million
        out[k] = v
    if raw.get("beat_market") in (True, "true", "yes"):
        out["beat_market"] = True
    markets = raw.get("markets")
    if isinstance(markets, str):
        markets = [markets]
    if isinstance(markets, list):
        from .universe import LEGACY_MARKETS
        known = {m.lower(): m for m in MARKET_WORDS}
        old = {m.lower(): cs for m, cs in LEGACY_MARKETS.items()}
        picked = [known[str(m).strip().lower()] for m in markets if str(m).strip().lower() in known]
        if picked:
            out["markets"] = list(dict.fromkeys(picked))
        meant = [c for m in markets for c in old.get(str(m).strip().lower(), [])]  # a model that still says "US" or "Gulf"
        if meant:
            out["countries"] = list(dict.fromkeys(meant))
    countries = raw.get("countries")
    if isinstance(countries, str):
        countries = [countries]
    if isinstance(countries, list):
        from .universe import COUNTRY_GROUPS, REGION_OF_COUNTRY
        known = {c.lower(): [c] for c in REGION_OF_COUNTRY} | {g.lower(): cs for g, cs in COUNTRY_GROUPS.items()}
        picked = [c for x in countries for c in known.get(str(x).strip().lower(), [])]
        if picked:
            out["countries"] = list(dict.fromkeys([*out.get("countries", []), *picked]))
    if raw.get("sort") in SORTS:
        out["sort"] = raw["sort"]
    words = {w: s for s, ws in SECTOR_WORDS.items() for w in ws}
    for key in ("sector", "exclude_sector"):
        given = str(raw.get(key) or "").strip().lower()
        sector = {x.lower(): x for x in SECTORS}.get(given) or words.get(given)  # "Tech" as well as "Technology"
        if sector:
            out[key] = sector
    # Industries in Yahoo's exact names (a model's own words are dropped); "Banks" alone, as the rules give it, stays
    from .universe import INDUSTRIES
    exact = {n.lower(): n for n in INDUSTRIES}
    for keys, out_key in ((("industries", "industry"), "industry"), (("exclude_industries", "exclude_industry"), "exclude_industry")):
        given = [x for k in keys for x in ([raw[k]] if isinstance(raw.get(k), str) else raw.get(k) or []) if isinstance(x, str)]
        if [g.strip().lower() for g in given] == ["banks"]:
            out[out_key] = "Banks"
            continue
        names = [exact[g.strip().lower()] for g in given if g.strip().lower() in exact]
        if names:
            out[out_key] = list(dict.fromkeys(names))
    return out


def parse_query(text):
    """Turn a natural-language screen into filters. The keyword rules always run, because they reliably catch what was
    literally asked for; a model, when one is set up, adds to them and overrides where it read a value. Small local
    models in particular drop words like "cheap" or "low debt", so their reply alone would screen less than was asked.
    An unusable reply is asked for once more, and after that the rules stand alone. When the rules read every word,
    the model isn't asked: it could only add seconds, tokens and its own limits."""
    rules, typed, aside = _rules(text.lower())
    unread = [w for w in rules.get("ignored", []) if w not in aside.values()]
    if available() and unread:
        from .universe import INDUSTRIES
        prompt = ("Convert this stock screen request into a JSON object using only these keys (omit unused ones): "
                  + json.dumps({**FILTER_SPEC, "unread": "list of the request's own words for anything no key can express (e.g. 'wide moat')"})
                  + "\nWhat words mean here: " + MEANINGS
                  + "\nINDUSTRIES: " + "; ".join(INDUSTRIES)
                  + "\nReply with the JSON object only, no explanation.\nREQUEST: " + text)
        for attempt in range(2):
            try:
                raw = complete(prompt if attempt == 0 else prompt + "\nYour last reply couldn't be read. Reply with one JSON object and nothing else.",
                               system="You convert screening requests into strict JSON filters.", max_tokens=300, effort="low")
                reply = _first_json_object(raw)
            except Exception:
                continue
            filters = {k: v for k, v in _tidy_filters(reply).items() if k not in aside}
            unread_by_model = reply.get("unread") if isinstance(reply.get("unread"), list) else []
            not_read = [str(x) for x in unread_by_model if isinstance(x, (str, int, float))][:6]
            # A number you typed stands. A word's defined meaning ("cheap" is P/E 18) stands over the model's own
            # limit, unless the model's is a number in the request, which it read where the rules didn't. The model
            # fills in what the rules couldn't read, such as a market named in other words.
            said = _numbers_in(text)
            merged = {**filters, **{k: v for k, v in rules.items() if k != "ignored" and (k in typed or not _is_said(k, filters.get(k), said))}}
            if merged.get("sector") and merged.get("sector") == merged.get("exclude_sector"):
                merged.pop("sector")
            if "exclude_industry" in rules and "exclude_sector" not in rules:  # "excluding banks" rules out banks, not every financial company
                merged.pop("exclude_sector", None)
            if merged.get("industry") and merged.get("sector") and "industry" not in rules and "sector" not in rules:
                merged.pop("sector")  # the model's industries say it more narrowly than its sector
            # Still reported: a limit pointing the way the screen can't filter, and what the model couldn't express
            if aside or not_read:
                merged["ignored"] = [*aside.values(), *not_read]
            return merged
    return rules


def _numbers_in(text):
    return {float(x) for x in re.findall(r"\d+(?:\.\d+)?", text)}


def _is_said(key, value, said):
    """Whether a limit's value is a number written in the request (a share as its percentage: 0.04 as 4)."""
    if not isinstance(value, (int, float)):
        return False
    shown = value * 100 if key in FRACTIONS or key in RETURNS else value
    return any(abs(shown - n) < 1e-6 for n in said)


def industries_named(key):
    """Yahoo's industry names a key from INDUSTRY_WORDS stands for ("Insurance" is all four kinds of insurer); "|"
    separates alternatives, and "Retail" isn't a retail REIT."""
    from .universe import INDUSTRIES
    parts = [p.lower() for p in key.split("|")]
    return [n for n in INDUSTRIES if any(p in n.lower() for p in parts) and ("reit" in key.lower() or not n.startswith("REIT"))]


_INDUSTRY_PHRASES = sorted(((w, k) for k, ws in INDUSTRY_WORDS.items() for w in ws), key=lambda x: -len(x[0]))


def _industries_in(t):
    """The industries a request names, in Yahoo's names, and the text with those words removed. The longest phrase
    is read first, so "health insurers" is health plans, not insurers too."""
    names = []
    for w, key in _INDUSTRY_PHRASES:
        if _has(t, w):
            names += industries_named(key)
            t = re.sub(rf"(?<![\w/.]){re.escape(w)}(?![\w/])", " ", t)
    return list(dict.fromkeys(names)), t


def _industry_of_word(word):
    return next((industries_named(k) for k, ws in INDUSTRY_WORDS.items() if word in ws), None)


def _has(t, *words):
    return any(re.search(rf"(?<![\w/.]){re.escape(w)}(?![\w/])", t) for w in words)


# Limits a typed number can set: the key, the words that name it, which way its limit naturally points, and whether it's
# a share (4% or 0.04). "15x earnings", "4 percent" and "3%+" are written out first in the forms these read.
_LESS = r"under|below|less than|lower than|cheaper than|at most|max(?:imum)?|up to|no (?:more|higher) than|or (?:less|lower|below|under)|<=?"
_MORE = r"over|above|more than|higher than|greater than|at least|min(?:imum)?|or (?:more|higher|above|better)|\+|>=?"
_LESS_RE = re.compile(rf"(?:^|[^a-z])(?:{_LESS})(?![a-z])")
_MORE_RE = re.compile(rf"(?:^|[^a-z])(?:{_MORE})(?![a-z])")
# Each entry: the key for a lower limit and for an upper one (None where the screen has no such limit: a minimum P/E
# isn't offered), the words that name it, the way it points when no word says ("P/E 15" is a maximum), and the kind
# of number: "share" (4% or 0.04), "return" (a share that may be negative), "money" (US dollars: "$10bn") or "plain".
# The factor scores come first, so "growth score above 70" isn't read as revenue growth.
LIMITS = [
    (("min_value", None), r"value\s+score", "min", "plain"),
    (("min_quality", None), r"quality\s+score", "min", "plain"),
    (("min_growth", None), r"growth\s+score", "min", "plain"),
    (("min_risk", None), r"(?:risk|safety|calm)\s+score", "min", "plain"),
    ((None, "max_pe"), r"p/?e(?:\s+ratio)?|price[ /-]to[ /-]earnings(?:\s+ratio)?|earnings multiple", "max", "plain"),
    ((None, "max_pb"), r"p/?b(?:\s+ratio)?|price[ /-]to[ /-]book(?:\s+ratio)?", "max", "plain"),
    (("min_div_yield", None), r"(?:dividend\s+)?yield(?:s|ing)?|dividends?|pay(?:s|ing)?", "min", "share"),
    (("min_rev_growth", None), r"(?:revenue|sales)\s+growth|grow(?:th|ing)", "min", "share"),
    (("min_roe", None), r"roe|return on equity", "min", "share"),
    ((None, "max_de"), r"debt[ /-]to[ /-]equity(?:\s+ratio)?|d/e|debt", "max", "plain"),
    ((None, "max_vol"), r"volatility|vol", "max", "share"),
    (("min_momentum", None), r"momentum(?:\s+score)?", "min", "plain"),
    (("min_score", None), r"(?:overall\s+|composite\s+)?score", "min", "plain"),
    (("min_rsi", "max_rsi"), r"rsi", "max", "plain"),
    (("min_ret1y", "max_ret1y"), r"(?:1|one)[ -]?y(?:ea)?r\s+return|(?:annual|yearly|past[ -]year|12[ -]month)\s+return|return\s+over\s+(?:the\s+)?(?:past|last)\s+year", "min", "return"),
    (("min_ytd", "max_ytd"), r"ytd(?:\s+return)?|year[ -]to[ -]date(?:\s+return)?", "min", "return"),
    (("min_mcap", "max_mcap"), r"market\s+cap(?:itali[sz]ation)?|mcap|market\s+value", "min", "money"),
]
_OP = rf"(?:{_LESS}|{_MORE})"
_TAIL = r"(?P<after>\s*(?:\+|or (?:more|higher|above|better|less|lower|below|under)\b))?"
_SCALE_WORDS = {"t": 1e12, "tn": 1e12, "trillion": 1e12, "b": 1e9, "bn": 1e9, "billion": 1e9, "m": 1e6, "mn": 1e6, "million": 1e6}


def _reads_as_limit(m, kind):
    """A number is a limit when it says so: a share needs a % or a word like "above" ("top 10 dividend stocks" isn't a
    10% yield), and a number before the metric needs one of those too ("15x earnings" is written "15 pe" and counts)."""
    d = m.groupdict()
    mid = " " + (d.get("mid") or "") + " "
    op = bool(_LESS_RE.search(mid) or _MORE_RE.search(mid) or d.get("op") or d.get("after"))
    if kind in ("share", "return") and not d.get("pct") and not op:
        return False
    if kind == "money" and not d.get("unit") and not op:
        return False
    return "mid" in d or op or bool(d.get("pct")) or bool(d.get("unit"))


def _value(m, kind, key):
    n = float(m.group("n"))
    if kind in ("share", "return"):
        return n / 100 if m.group("pct") or abs(n) > 1 else n
    if kind == "money":  # US dollars; a bare number is billions ("market cap above 10")
        unit = (m.groupdict().get("unit") or "").strip()
        return n * _SCALE_WORDS[unit] if unit else n * 1e9 if n < 10000 else n
    return n / 100 if key == "max_de" and m.group("pct") else n


# Phrases that carry a number of their own: (pattern, key, how the number becomes the value)
_PHRASES = [
    # "down 30% from its high", "at least 25% below the 52-week high", "30% off highs"
    (r"(?:(?:down|off|fallen|fell|dropped|falling|trading|sitting|at least|more than|over)\s+)*(?P<n>\d+(?:\.\d+)?)\s*%\s*(?:or more\s+)?"
     r"(?:below|off|from|under|beneath)\s+(?:its\s+|their\s+|the\s+)?(?:52[ -]?(?:week|wk)\s+|(?:1|one)[ -]year\s+|yearly\s+|annual\s+)?highs?\b",
     "min_off_high", lambda n: n / 100),
    (r"within\s+(?P<n>\d+(?:\.\d+)?)\s*%\s+of\s+(?:its\s+|their\s+|the\s+|a\s+)?(?:52[ -]?(?:week|wk)\s+|(?:1|one)[ -]year\s+)?highs?\b", "max_off_high", lambda n: n / 100),
    (r"within\s+(?P<n>\d+(?:\.\d+)?)\s*%\s+of\s+(?:its\s+|their\s+|the\s+|a\s+)?(?:52[ -]?(?:week|wk)\s+|(?:1|one)[ -]year\s+)?lows?\b", "max_above_low", lambda n: n / 100),
    # "up 20% over the past year", "fell 30% in the last 12 months"; "this year" is since 1 January
    (r"(?P<dir>up|gained|rose|risen|returned|climbed|down|fell|fallen|lost|dropped|declined)\s+(?:(?:at least|more than|over|by)\s+)?(?P<n>\d+(?:\.\d+)?)\s*%\s+"
     r"(?:or more\s+)?(?:(?:over|in|during)\s+)?(?:the\s+)?(?:past|last)\s+(?:year|12 months|twelve months)\b", "ret1y", None),
    (r"(?P<dir>up|gained|rose|risen|returned|climbed|down|fell|fallen|lost|dropped|declined)\s+(?:(?:at least|more than|over|by)\s+)?(?P<n>\d+(?:\.\d+)?)\s*%\s+"
     r"(?:or more\s+)?(?:(?:so far\s+)?this\s+year|year[ -]to[ -]date|ytd)\b", "ytd", None),
]
_DOWN_WORDS = ("down", "fell", "fallen", "lost", "dropped", "declined")
# "doubled over the past year" (+100%), "tripled" (+200%), "halved this year" (-50%)
_MULTIPLES = {"doubled": 1.0, "tripled": 2.0, "halved": -0.5}
_PERIODS = [(r"(?:(?:over|in|during)\s+)?(?:the\s+)?(?:past|last)\s+(?:year|12 months|twelve months)\b", "ret1y"),
            (r"(?:(?:so far\s+)?this\s+year|year[ -]to[ -]date|ytd)\b", "ytd")]


def _typed_limits(t):
    """Numbers typed for a limit, either way round ("yield above 4%", "at least 4% yield", "under 15x earnings").
    Returns the limits, a note for each limit pointing the way the screen can't apply ("P/E above 30"), and the text
    with what was read blanked out, so what's left can be reported as not understood."""
    t = re.sub(r"\s*\b(?:percent|per cent|pct)\b", "%", t)
    t = re.sub(r"(\d+(?:\.\d+)?)\s*(?:x|times)\s+(?:(?:trailing|forward)\s+)?(?:earnings|eps|profits?)\b", r"\1 pe", t)
    t = re.sub(rf"\b({_LESS})\s*(\d+(?:\.\d+)?)\s*x\b", r"\1 \2 pe", t)
    found, aside = {}, []
    for pattern, key, conv in _PHRASES:
        if m := re.search(pattern, t):
            n = float(m.group("n"))
            if conv:
                found[key] = conv(n)
            else:  # a return: "up 20%" is at least +20%, "down 30%" at most -30%
                down = m.group("dir") in _DOWN_WORDS
                found[("max_" if down else "min_") + key] = (-n if down else n) / 100
            t = t[:m.start()] + " " + t[m.end():]
    for period, key in _PERIODS:
        if m := re.search(rf"\b(?:have\s+|has\s+)?(?P<w>{'|'.join(_MULTIPLES)})\s+{period}", t):
            v = _MULTIPLES[m.group("w")]
            found[("max_" if v < 0 else "min_") + key] = v
            t = t[:m.start()] + " " + t[m.end():]
    stop = r"(?!\b(?:and|with|but)\b)[^\d\n,;]"
    for (lo, hi), subj, way, kind in LIMITS:
        if lo == "min_score":  # "quality score" is a factor's, not the overall score
            subj = r"(?<!value )(?<!quality )(?<!growth )(?<!momentum )(?<!risk )(?<!safety )(?<!calm )" + f"(?:{subj})"
        sign = "-?" if kind == "return" else ""
        unit = rf"(?P<unit>\s*(?:{'|'.join(sorted(_SCALE_WORDS, key=len, reverse=True))})\b)?" if kind == "money" else ""
        cash = r"\$?" if kind == "money" else ""
        num = rf"{cash}(?P<n>{sign}\d+(?:\.\d+)?){unit}\s*(?P<pct>%)?"
        forms = (rf"\b(?:{subj})\b(?P<mid>{stop}{{0,25}}?){num}{_TAIL}",
                 rf"(?:(?P<op>{_OP})\s*)?{num}{_TAIL}\s*(?:(?!(?:and|with|but|or)\b)[a-z]+\s+){{0,2}}?\b(?:{subj})\b")
        for form in forms:
            m = next((m for m in re.finditer(form, t) if _reads_as_limit(m, kind)), None)
            if not m:
                continue
            d = m.groupdict()
            ops = (d.get("mid") or "") + " " + (d.get("op") or "") + " " + (d.get("after") or "")
            points = "max" if _LESS_RE.search(ops) else "min" if _MORE_RE.search(ops) else way
            key = lo if points == "min" else hi
            v = _value(m, kind, key or lo or hi)
            if key is None or (key in SCORES and v > 100):
                aside.append((lo or hi, " ".join(m.group(0).split())))  # "yield under 2%" asks for what the screen doesn't filter
            else:
                found[key] = v
            t = t[:m.start()] + " " + t[m.end():]
            break
    return found, aside, t


# Words with a defined meaning (MEANINGS) for the limits added with them: size, the 52-week range, RSI, book value
_WORD_LIMITS = [
    (r"\bmega[ -]?caps?\b", {"min_mcap": 200e9}),
    (r"\b(?:large[ -]?caps?|big[ -]?caps?|blue[ -]chips?|big (?=pharma|tech|banks?|oil|companies|names))\b", {"min_mcap": 10e9}),
    (r"\bmid[ -]?caps?\b", {"min_mcap": 2e9, "max_mcap": 10e9}),
    (r"\bsmall[ -]?caps?\b", {"max_mcap": 2e9}),
    (r"\boversold\b", {"max_rsi": 30}),
    (r"\boverbought\b", {"min_rsi": 70}),
    # "near their highs", "at 52-week lows", "near the low." but not "at low valuations" or "near high yield"
    (r"\b(?:near|close to|at|hitting|making)\s+(?:its\s+|their\s+|the\s+|new\s+)?(?:(?:52[ -]?(?:week|wk)|(?:1|one)[ -]year|yearly)\s+highs?\b|highs\b|high(?=\s*(?:$|[,.;])))", {"max_off_high": 0.05}),
    (r"\b(?:near|close to|at|hitting|making)\s+(?:its\s+|their\s+|the\s+|new\s+)?(?:(?:52[ -]?(?:week|wk)|(?:1|one)[ -]year|yearly)\s+lows?\b|lows\b|low(?=\s*(?:$|[,.;])))", {"max_above_low": 0.10}),
    (r"\bbeaten[ -]down\b|\bfallen angels?\b", {"min_off_high": 0.25}),
    (r"\b(?:below|under|beneath)\s+(?:its\s+|their\s+)?book(?:\s+value)?\b", {"max_pb": 1.0}),
    (r"\b(?:beat(?:s|ing)?|outperform(?:s|ed|ing)?)\s+the\s+(?:market|world|index)\b|\bmarket[ -]beat(?:ers|ing)\b|\boutperformers\b", {"beat_market": True}),
    (r"\b(?:largest|biggest)\b", {"sort": "size"}),
    (r"\b(?:best|top)[ -]performing\b|\bbest performers\b|\bwinners\b", {"sort": "return"}),
]


def _word_limits(t):
    found = {}
    for pattern, limits in _WORD_LIMITS:
        if re.search(pattern, t):
            for k, v in limits.items():
                found.setdefault(k, v)
            t = re.sub(pattern, " ", t)
    return found, t


def _parse_rules(t):
    """Keyword rules, matching whole words. Anything they can't act on comes back under "ignored" to show the user."""
    return _rules(t)[0]


def _rules(t):
    """The rules' reading, the keys set from numbers typed (which nothing overrides), and those set aside."""
    f, ignored = {}, []

    # Set aside what can't be honoured, rather than reading "not cheap" as cheap or dividend growth as yield
    def set_aside(m):
        ignored.extend(m.group(0).split()[1 if m.group(0).split()[0] in ("not", "non") else 0:])
        return " "

    # "not tech", "no banks", "excluding energy": a sector ruled out, which the screen can apply. Other words after
    # "not" are set aside; after "no" they're left alone, since "no debt" means low debt.
    def rule_out(m):
        neg, word = m.group(1), m.group(2)
        if word in ("bank", "banks", "banking"):  # banks, not insurers and the rest of the financial sector
            was = f.get("exclude_industry")
            f["exclude_industry"] = "Banks" if not was else list(dict.fromkeys([*was, *industries_named("Banks")]))
            return " "
        sector = next((s for s, ws in SECTOR_WORDS.items() if word in ws), None)
        if sector:
            was = f.get("exclude_sector")
            f["exclude_sector"] = sector if not was or was == sector else list(dict.fromkeys([*([was] if isinstance(was, str) else was), sector]))
            return " "
        names = _industry_of_word(word)  # "excluding tobacco", "no airlines"
        if names:
            was = f.get("exclude_industry")
            f["exclude_industry"] = list(dict.fromkeys([*(industries_named("Banks") if was == "Banks" else was or []), *names]))
            return " "
        return set_aside(m) if neg in ("not", "non") else m.group(0)
    # "not in tech", "other than energy", "outside utilities": the same as "not tech" (read as "in tech", it screened for it)
    t = re.sub(r"\b(?:other than|apart from|anything but|outside(?: of)?)\s+(?:the\s+|any\s+)?", "excluding ", t)
    t = re.sub(r"\b(not|excluding|except|without)\s+(?:(?:in|from|any|the|for)\s+)+", r"\1 ", t)
    # A P/E or P/B under a negative number: no such limit can be set, and dropping the minus would invent one
    t = re.sub(r"\b(?:p/?e|p/?b|price[ /-]*(?:to[ -])?(?:earnings|book))\b[^\d,;-]{0,20}-\s?\d[\d.]*", set_aside, t)
    # "excluding banks and insurers", "not tech or energy": every one in the list is ruled out
    excl = "|".join(sorted({re.escape(w) for w in ("bank", "banks", "banking", *(w for ws in SECTOR_WORDS.values() for w in ws),
                                                   *(w for ws in INDUSTRY_WORDS.values() for w in ws if " " not in w))}, key=len, reverse=True))

    def rule_out_all(m):
        for word in re.split(r"\s*(?:,|\band\b|\bor\b|\bnor\b)\s*", m.group(2)):
            if word.strip():
                rule_out(re.match(r"(\w+)[ -]([\w-]+)", f"{m.group(1)} {word.strip()}"))
        return " "
    t = re.sub(rf"\b(not|non|no|excluding|except|without)[ -]((?:{excl})(?:\s*(?:,|\band\b|\bor\b|\bnor\b)\s*(?:{excl}))+)\b", rule_out_all, t)
    t = re.sub(r"\b(not|non|no|excluding|except|without)[ -](\w+)", rule_out, t)
    t = re.sub(r"\bdividend growth\b", set_aside, t)
    # Asking for the opposite of a word's meaning: set aside, never read as that meaning ("negative revenue growth" isn't growth)
    t = re.sub(r"\b(?:negative|declining|shrinking|falling|slowing|weak)\s+(?:(?:revenue|sales|earnings|profit|profits)\s+)?growth\b"
               r"|\b(?:declining|shrinking|falling)\s+(?:revenue|sales|earnings|profits?)\b|\bhigh(?:er)?\s+(?:debt|leverage)\b", set_aside, t)
    t = re.sub(r"\blow(?:er)?\s+(?:p/?e|pe ratios?|p/?e ratios?|valuations?)\b", " cheap ", t)
    said = t
    typed, aside, t = _typed_limits(t)
    f.update(typed)
    ignored += [phrase for _, phrase in aside]
    worded, t = _word_limits(t)
    for k, v in worded.items():
        if k not in typed and k not in dict(aside) and k not in f:
            f[k] = v

    from .universe import COUNTRY_GROUPS, REGION_OF_COUNTRY
    # "Latin American", "North American" and "South American" hold "American", which isn't the US there
    not_latin = re.sub(r"\b(?:latin|north|south)[ -]americ(?:a|an)\b", " ", t)
    countries = [c for c, words in COUNTRY_WORDS.items() if _has(not_latin if c == "United States" else t, *words)]
    countries += [c for g, words in GROUP_WORDS.items() if _has(t, *words) for c in COUNTRY_GROUPS[g]]
    # "South African" holds "African": a region a named country is in isn't asked for as a whole
    markets = [m for m, words in MARKET_WORDS.items() if _has(t, *words) and not any(REGION_OF_COUNTRY.get(c) == m for c in countries)]
    # "us" on its own is usually the pronoun, as in "show us"
    # ...but before "stocks" or a sector ("US banks", "US tech") it's the country
    nouns = "|".join(["stocks?", "shares", "companies", "market", "equities", "listed", "names"] + [re.escape(w) for ws in SECTOR_WORDS.values() for w in ws])
    if re.search(rf"(?<!show )(?<!give )(?<!find )(?<!tell )(?<!get )(?<!let )\bus[ -](?:[a-z]+ ){{0,2}}(?:{nouns})\b|\bin the us\b", t):
        countries.insert(0, "United States")
    if markets:
        f["markets"] = list(dict.fromkeys(m for m in MARKET_WORDS if m in markets))
    if countries:
        f["countries"] = list(dict.fromkeys(countries))
    industries, t = _industries_in(t)
    for sector, words in SECTOR_WORDS.items():
        if _has(t, *words) or (sector == "Real Estate" and "real estate" in t):
            f["sector"] = sector
            break
    # "Banks" means banks, not every financial company: insurers and asset managers are Financial Services too
    if _has(t, "bank", "banks", "banking"):
        if industries:
            industries += industries_named("Banks")
        else:
            f["industry"] = "Banks"
    if industries:
        from .universe import INDUSTRIES
        f["industry"] = industries
        # "insurers and tech": either one, so the sector's industries join the list rather than ruling insurers out
        if f.get("sector") and any(INDUSTRIES[n] != f["sector"] for n in industries):
            sector = f.pop("sector")
            f["industry"] = list(dict.fromkeys([*industries, *(n for n, s in INDUSTRIES.items() if s == sector)]))
        elif f.get("sector"):
            f.pop("sector")  # the industries say it more narrowly

    # What words mean here (MEANINGS), where no number was typed for the same limit; a typed number always stands
    unset = lambda k: k not in typed and k not in dict(aside)  # noqa: E731
    if _has(t, "dividend", "dividends", "income", "yield", "yielding") and unset("min_div_yield"):
        f["min_div_yield"] = 0.025
        f["sort"] = "divYield"
    elif "min_div_yield" in typed and _has(said, "dividend", "dividends", "income"):  # "dividend stocks yielding 4%+"
        f["sort"] = "divYield"
    if "min_rev_growth" in typed:
        f.setdefault("sort", "growth")
    elif _has(t, "growth", "growing") and unset("min_rev_growth"):
        f["min_rev_growth"] = 0.10
        f.setdefault("sort", "growth")
    if _has(t, "cheap", "undervalued", "value"):
        if unset("max_pe"):
            f["max_pe"] = 18
        f.setdefault("sort", "value")
    if _has(t, "low debt", "no debt") and unset("max_de"):
        f["max_de"] = 0.5
    if _has(t, "profitable", "quality"):
        if unset("min_roe"):
            f["min_roe"] = 0.12
        f.setdefault("sort", "quality")
    if _has(t, "momentum", "trending", "uptrend"):
        if unset("min_momentum"):
            f["min_momentum"] = 60
        f.setdefault("sort", "momentum")
    if _has(t, "low vol", "low volatility", "low risk", "safe", "defensive", "steady", "stable", "quiet", "calm", "boring"):
        if unset("max_vol"):
            f["max_vol"] = 0.25
        f.setdefault("sort", "risk")

    known = RULE_WORDS | FILLER_WORDS | {w for ws in (*MARKET_WORDS.values(), *COUNTRY_WORDS.values(), *GROUP_WORDS.values(), *SECTOR_WORDS.values()) for w in ws}
    ignored += [w for w in re.findall(r"[a-z][a-z/.'-]*", t) if w.strip(".'") not in known]
    ignored += re.findall(r"\d+(?:\.\d+)?\s*%", t)  # a number left over (the 6% in "between 3% and 6%") wasn't applied: said so
    if ignored:
        f["ignored"] = list(dict.fromkeys(ignored))
    return f, set(typed), dict(aside)
