"""SQLite storage: your records (watchlist, transactions, journal, alerts, settings...) in the main file, and the
market data cache in a file of its own beside it (`<name>-cache.db`), attached to every connection as `cachedb`, so
every query still says just `cache`. Your records stay a few hundred KB, quick to copy, and the cache file can be
deleted at any time: the app downloads it again. Both files are in WAL mode, so a page reading isn't held up while the
background writes."""
import json
import logging
import math
import os
import re
import sqlite3
import threading
import time
from pathlib import Path

from .universe import DEFAULT_TILES, REGIONS

_DEFAULT_DB = Path(__file__).resolve().parent.parent / "data" / "clearyield.db"
DB_PATH = Path(os.getenv("CLEARYIELD_DB", _DEFAULT_DB))



def cache_path(path=None):
    """The market data cache's file, beside the database: clearyield.db -> clearyield-cache.db."""
    path = Path(path or DB_PATH)
    return path.with_name(f"{path.stem}-cache{path.suffix or '.db'}")


_lock = threading.Lock()
log = logging.getLogger("clearyield.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS cachedb.cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, ts REAL NOT NULL);
CREATE TABLE IF NOT EXISTS watchlist (ticker TEXT PRIMARY KEY, tags TEXT DEFAULT '', note TEXT DEFAULT '', added REAL);
CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'buy', date TEXT DEFAULT '',
    shares REAL, price REAL, amount REAL, note TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, ticker TEXT, action TEXT, price REAL,
    thesis TEXT DEFAULT '', invalidation TEXT DEFAULT '', stop_price REAL, target_price REAL,
    review_date TEXT DEFAULT '', outcome TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT, kind TEXT, value REAL,
    active INTEGER DEFAULT 1, created REAL, triggered REAL, message TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS buckets (ticker TEXT PRIMARY KEY, bucket TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS score_history (
    date TEXT NOT NULL, ticker TEXT NOT NULL, composite REAL, stance TEXT, factors TEXT, PRIMARY KEY (date, ticker));
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created REAL, ticker TEXT NOT NULL, side TEXT NOT NULL, shares REAL NOT NULL,
    limit_price REAL NOT NULL, currency TEXT DEFAULT '', reason TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'approved',
    closed REAL, fill_shares REAL, fill_price REAL, fill_date TEXT DEFAULT '', fee REAL, tx_id INTEGER);
CREATE TABLE IF NOT EXISTS cash (
    id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL,
    currency TEXT NOT NULL, note TEXT DEFAULT '');
"""

ADDED_COLUMNS = {
    # The score and benchmark when a decision was recorded, so the scorecard can judge it later
    "journal": {"score": "REAL", "stance": "TEXT", "factors": "TEXT", "benchmark": "TEXT"},
    # A fired alert stays in the digest until it's dismissed
    "alerts": {"dismissed": "INTEGER DEFAULT 0"},
    # A dividend's tax withheld at source, in the currency paid, when you enter it: the tax year credits it
    "transactions": {"withheld": "REAL"},
}

DEFAULT_SETTINGS = {
    "base_currency": "USD",
    "risk_free_rate": 0.04,
    "weights": {"value": 0.2, "quality": 0.2, "growth": 0.2, "momentum": 0.2, "risk": 0.2},
    "targets": {"Stocks": 20, "ETFs": 80, "Crypto": 0},  # in step with core_target: 80% in broad funds
    "benchmark": "ACWI",  # world shares: what someone investing everywhere is compared with
    "dashboard_tiles": DEFAULT_TILES,
    "custom_tiles": [],  # [{"ticker", "name"}], each checked for price history when added
    "core_target": 80,
    "regions": list(REGIONS),  # the regions you follow: only their stocks are downloaded, screened and ranked against
    "alert_email": "",  # where triggered alerts are emailed; the mail server itself is in .env (mailer.py)
    "email_alerts": False,
    "backup_copy_dir": "",  # a second folder for the automatic backups (another drive): a disk failure loses neither
    "ai_privacy": False,  # Ask hides amounts of money and share counts from the AI provider (agent.redact)
    # What an order costs at your broker (orders.py): a fixed fee per order in the base currency, a share of the order,
    # a currency conversion charge when the order isn't in the base currency, and the most a fee may be of an order
    # before it's left for next month
    "costs": {"fixed": 0.0, "pct": 0.0, "fx_pct": 0.0, "max_drag": 0.01},
    # New money never takes one holding (other than a broad index fund) above this share of the portfolio
    "max_holding": 10,
    # How value, quality and growth are scored (insights.within_sector): "fixed" thresholds, the same for every
    # company, or "sector": the share of the stock's sector it beats on the fixed-threshold score
    "score_basis": "fixed",
    "fund_costs": {},  # {ticker: yearly cost as a fraction}, entered from a fund's factsheet; stands over Yahoo's figure
    # What you invest each month and the goal it's for (plan.py): the goal in today's money by a date, with the yearly
    # return and inflation the check assumes
    "plan": {"monthly": 0, "goal": 0, "by": "", "expected": 0.06, "inflation": 0.02},
    "setup_dismissed": False,  # the dashboard's first-run checklist hidden before every step was done (firstrun.py)
    # Where you're resident for tax ("" not chosen, "other" none of the listed), your answers to its questions, and
    # funds' kind and domicile where the name and listing guess wrong (taxlaw.py)
    "tax_residence": "",
    "tax_options": {},
    "fund_tax": {},
}


def _connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(DB_PATH, check_same_thread=False)
    c.row_factory = sqlite3.Row
    c.execute("ATTACH DATABASE ? AS cachedb", (str(cache_path()),))
    # With WAL, NORMAL is still safe against corruption; at most the last moment's writes are lost in a power cut
    c.execute("PRAGMA main.synchronous = NORMAL")
    c.execute("PRAGMA cachedb.synchronous = NORMAL")
    return c


def _move_cache_out(c):
    """Databases from before the split kept the cache in the main file: it moves to its own file once, and the main
    file is compacted to what you entered."""
    if not c.execute("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'cache'").fetchone():
        return
    c.execute("CREATE TABLE IF NOT EXISTS cachedb.cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, ts REAL NOT NULL)")
    moved = c.execute("INSERT OR IGNORE INTO cachedb.cache SELECT key, value, ts FROM main.cache").rowcount
    c.execute("DROP TABLE main.cache")
    c.commit()
    c.execute("VACUUM main")
    log.info("Moved %s cached items to %s", moved, cache_path().name)


def init():
    with _lock:
        c = _connect()
        try:
            # WAL is kept in the file once set: readers and the writer no longer block each other
            c.execute("PRAGMA main.journal_mode = WAL")
            c.execute("PRAGMA cachedb.journal_mode = WAL")
            _move_cache_out(c)
            c.executescript(SCHEMA)
            # Columns added after the first release: databases created earlier gain them here
            # Before the ledger there was only a table of current lots: each one becomes a buy
            if c.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'holdings'").fetchone():
                c.execute("INSERT INTO transactions (id, ticker, kind, date, shares, price, note) "
                          "SELECT id, ticker, 'buy', CASE WHEN bought GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN bought ELSE '' END, "
                          "shares, cost, COALESCE(note, '') FROM holdings")
                c.execute("DROP TABLE holdings")
            for table, added in ADDED_COLUMNS.items():
                have = {r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
                for col, kind in added.items():
                    if col not in have:
                        c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {kind}")
            c.commit()
        finally:
            c.close()


def q(sql, params=()):
    with _lock:
        c = _connect()
        try:
            return [dict(r) for r in c.execute(sql, params).fetchall()]
        finally:
            c.close()


def x_many(sql, rows):
    """Insert several rows in one transaction, so a failure adds none of them."""
    with _lock:
        c = _connect()
        try:
            c.executemany(sql, rows)
            c.commit()
        finally:
            c.close()


def x_count(sql, params=()):
    """Run a change and say how many rows it touched: an UPDATE ... WHERE status=... that claims a row only once."""
    with _lock:
        c = _connect()
        try:
            n = c.execute(sql, params).rowcount
            c.commit()
            return n
        finally:
            c.close()


def x(sql, params=()):
    with _lock:
        c = _connect()
        try:
            cur = c.execute(sql, params)
            c.commit()
            return cur.lastrowid
        finally:
            c.close()


# ---- cache ----
# A copy in memory of each cache row this process has read or written, as (stored JSON, timestamp). One portfolio
# view reads the same price histories and rates many times, and each read was a new SQLite connection: this skips
# that while keeping the same ages. Every read decodes its own copy, so no caller can change another's data. Only
# this process writes the cache; anything that changes it must go through these functions.
_mem = {}


def _mem_key(key):
    return (str(DB_PATH), key)


# The score research's ten-year series and statements are large (over 100 MB) and read once per build: kept out of
# the copy in memory, which held them for as long as the app ran
_NOT_IN_MEMORY = ("long:", "plain:", "stmts:", "scorecheck:")


def _cache_row(key):
    k = _mem_key(key)
    if k not in _mem:
        rows = q("SELECT value, ts FROM cache WHERE key=?", (key,))
        if not rows:
            return None
        if key.startswith(_NOT_IN_MEMORY):
            return (rows[0]["value"], rows[0]["ts"])
        _mem[k] = (rows[0]["value"], rows[0]["ts"])
    return _mem[k]


def cache_get(key, ttl):
    row = _cache_row(key)
    if row and time.time() - row[1] < ttl:
        return json.loads(row[0])
    return None


def cache_get_stale(key):
    row = _cache_row(key)
    return json.loads(row[0]) if row else None


def cache_set(key, value, ts=None):
    text, ts = json.dumps(value), ts or time.time()
    x("INSERT OR REPLACE INTO cache (key, value, ts) VALUES (?,?,?)", (key, text, ts))
    if not key.startswith(_NOT_IN_MEMORY):
        _mem[_mem_key(key)] = (text, ts)


def cache_expire(key=None):
    """Make everything (or one key) refresh on its next use, keeping old values to fall back on if Yahoo fails.
    The time written becomes negative: always too old to use, but still known, so pruning can tell its age."""
    if key is None:
        x("UPDATE cache SET ts = -abs(ts)")
        _mem.clear()
    else:
        x("UPDATE cache SET ts = -abs(ts) WHERE key = ?", (key,))
        _mem.pop(_mem_key(key), None)


CACHE_KEEP_DAYS = 90


def cache_prune(days=CACHE_KEEP_DAYS):
    """Drop what hasn't been refreshed for `days`: a symbol no longer looked at, or a key from an older version.
    Anything in use is refreshed within a week, so only dead entries go. Returns how many rows were removed."""
    cutoff = time.time() - days * 86400
    with _lock:
        c = _connect()
        try:
            gone = c.execute("DELETE FROM cache WHERE abs(ts) < ?", (cutoff,)).rowcount
            c.commit()
            if gone >= 500:
                c.execute("VACUUM cachedb")  # give the space back to the disk (only worth rewriting the whole file for a real clear-out)
        finally:
            c.close()
    if gone:
        _mem.clear()
    return gone


def cache_clear():
    x("DELETE FROM cache")
    _mem.clear()


# ---- backup ----
# Score history is here because Yahoo has no past fundamentals, so it could never be rebuilt
USER_TABLES = ("watchlist", "transactions", "journal", "alerts", "score_history", "buckets", "orders", "cash")
BACKUP_VERSION = 6  # 6 added cash (deposits and withdrawals)


def export_user_data():
    """Everything the user entered. The market data cache is left out because it can be downloaded again."""
    out = {"version": BACKUP_VERSION, "exported": time.time(), **{t: q(f"SELECT * FROM {t}") for t in USER_TABLES}}
    out["settings"] = {r["key"]: json.loads(r["value"]) for r in q("SELECT key, value FROM settings")}
    return out


# ---- automatic backups ----
# The same file "Download backup" gives, written once a day beside the database, the last AUTO_KEEP kept, and copied to
# a second folder when one is set (backup_copy_dir): years of entries shouldn't hang on one disk and on remembering to
# download a copy. Restore any of them with "Restore from file". Your records are a few KB, so a daily copy costs nothing.
AUTO_EVERY_DAYS = 1
AUTO_KEEP = 14
AUTO_PREFIX = "clearyield-auto-"
# Before a restore replaces everything, what was there is saved first, so a wrong file can be undone
BEFORE_RESTORE_PREFIX = "clearyield-before-restore-"
BEFORE_RESTORE_KEEP = 5
COPY_STATUS = {"error": None, "last": None}


def backup_dir():
    return DB_PATH.parent / "backups"


def auto_backups():
    """The automatic backups there are, newest first."""
    d = backup_dir()
    return sorted(d.glob(f"{AUTO_PREFIX}*.json"), key=lambda p: p.name, reverse=True) if d.exists() else []


def auto_backup(now=None, force=False):
    """Write this week's backup when the newest is AUTO_EVERY_DAYS old (or there's none), then keep the newest AUTO_KEEP.
    Returns the file written, or None. Written to a temporary name first, so a crash never leaves half a backup."""
    now = now or time.time()
    have = auto_backups()
    if have and not force and now - have[0].stat().st_mtime < AUTO_EVERY_DAYS * 86400:
        return None
    d = backup_dir()
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{AUTO_PREFIX}{time.strftime('%Y-%m-%d', time.localtime(now))}.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(export_user_data()), encoding="utf-8")
    os.replace(tmp, path)
    os.utime(path, (now, now))
    for old in auto_backups()[AUTO_KEEP:]:
        old.unlink(missing_ok=True)
    copy_backup(path)
    return path


def copy_backup(path):
    """The backup, and the frozen score research (which can never be redrawn), copied to the second folder when one is
    set, keeping the newest AUTO_KEEP there too. A failure is recorded for the Data card and never stops the app."""
    import shutil
    folder = get_settings().get("backup_copy_dir") or ""
    if not folder:
        COPY_STATUS.update(error=None)
        return None
    try:
        d = Path(folder)
        d.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, d / path.name)
        research = DB_PATH.parent / "research"
        if research.exists():
            for f in research.glob("*.json"):
                (d / "research").mkdir(exist_ok=True)
                shutil.copy2(f, d / "research" / f.name)
        for old in sorted(d.glob(f"{AUTO_PREFIX}*.json"), key=lambda p: p.name, reverse=True)[AUTO_KEEP:]:
            old.unlink(missing_ok=True)
        COPY_STATUS.update(error=None, last=time.strftime("%Y-%m-%d"))
        return d / path.name
    except OSError as e:
        COPY_STATUS.update(error=f"{type(e).__name__}: {e.strerror or e}")
        log.warning("backup copy to %s failed: %s", folder, e)
        return None


def before_restore():
    """What's in the app now, saved before a restore replaces it. Returns the file."""
    d = backup_dir()
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{BEFORE_RESTORE_PREFIX}{time.strftime('%Y-%m-%d-%H%M%S')}.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(export_user_data()), encoding="utf-8")
    os.replace(tmp, path)
    for old in sorted(d.glob(f"{BEFORE_RESTORE_PREFIX}*.json"), key=lambda p: p.name, reverse=True)[BEFORE_RESTORE_KEEP:]:
        old.unlink(missing_ok=True)
    return path


def auto_backup_status():
    have = auto_backups()
    return {"last": time.strftime("%Y-%m-%d", time.localtime(have[0].stat().st_mtime)) if have else None, "count": len(have),
            "folder": str(backup_dir()), "everyDays": AUTO_EVERY_DAYS, "keep": AUTO_KEEP,
            "copyFolder": get_settings().get("backup_copy_dir") or "", "copyError": COPY_STATUS["error"], "copyLast": COPY_STATUS["last"]}


def read_backup(backup):
    """Check a backup's shape, bringing an older version up to date. Raises ValueError if it can't be used."""
    if not isinstance(backup, dict) or backup.get("version") not in (1, 2, 3, 4, 5, BACKUP_VERSION):
        raise ValueError("This isn't a ClearYield backup, or it's from a different version.")
    if backup["version"] == 1:  # before the ledger, when there was a table of current lots
        lots = backup.get("holdings")
        if not isinstance(lots, list) or not all(isinstance(r, dict) for r in lots):
            raise ValueError("The backup's holdings section isn't usable.")
        backup = {**backup, "transactions": [{"id": r.get("id"), "ticker": r.get("ticker"), "kind": "buy", "date": r.get("bought") or "",
                                              "shares": r.get("shares"), "price": r.get("cost"), "note": r.get("note") or ""} for r in lots]}
    if backup["version"] < 3:
        backup = {**backup, "score_history": []}
    if backup["version"] < 4:
        backup = {**backup, "buckets": []}
    if backup["version"] < 5:
        backup = {**backup, "orders": []}
    if backup["version"] < 6:
        backup = {**backup, "cash": []}
    for t in USER_TABLES:
        if not isinstance(backup.get(t), list) or not all(isinstance(r, dict) for r in backup[t]):
            raise ValueError(f"The backup's {t} section isn't usable.")
    if not isinstance(backup.get("settings"), dict):
        raise ValueError("The backup's settings section isn't usable.")
    try:
        settings = check_settings(backup["settings"])
    except ValueError as e:
        raise ValueError(f"The backup's settings aren't usable: {e}")
    if any(r.get("bucket") not in ("core", "satellite") for r in backup["buckets"]):
        raise ValueError("Every bucket in the backup must be core or satellite.")
    from .orders import check_rows  # here: orders needs this module
    check_rows(backup["orders"])
    from .cash import check_rows as check_cash
    check_cash(backup["cash"])
    return {**backup, "settings": settings}


def restore_user_data(backup):
    """Replace all user data in one transaction, so a bad file changes nothing."""
    backup = read_backup(backup)
    with _lock:
        c = _connect()
        try:
            for t in USER_TABLES:
                known = [r["name"] for r in c.execute(f"PRAGMA table_info({t})")]
                c.execute(f"DELETE FROM {t}")
                for row in backup[t]:
                    cols = [k for k in row if k in known]  # only real columns, so a file can't inject SQL
                    if not cols:
                        raise ValueError(f"A row in the backup's {t} section has no usable fields.")
                    marks = ",".join("?" * len(cols))
                    c.execute(f"INSERT INTO {t} ({','.join(cols)}) VALUES ({marks})", [row[k] for k in cols])
            c.execute("DELETE FROM settings")
            for k, v in backup["settings"].items():  # already checked by read_backup
                if k in DEFAULT_SETTINGS:
                    c.execute("INSERT INTO settings (key, value) VALUES (?,?)", (k, json.dumps(v)))
            c.commit()
        except sqlite3.Error as e:
            c.rollback()
            raise ValueError(f"The backup couldn't be restored: {e}")
        except ValueError:
            c.rollback()
            raise
        finally:
            c.close()


# ---- settings ----
# Every setting is checked before it's stored, whether it comes from the page or a backup, so a bad value can neither
# break the pages that use it nor carry markup into them
FACTOR_KEYS = ("value", "quality", "growth", "momentum", "risk")
TARGET_KEYS = ("Stocks", "ETFs", "Crypto", "Other")
_SYMBOL = re.compile(r"[A-Z0-9^=.\-]{1,24}")
_CURRENCY = re.compile(r"[A-Z]{3}")
_EMAIL = re.compile(r"[^@\s<>\"',;:()\[\]]+@[^@\s<>\"',;:()\[\]]+\.[A-Za-z]{2,}")  # as mailer.EMAIL


def _num(v, lo, hi, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not lo <= v <= hi:
        raise ValueError(f"{what} must be a number from {lo:g} to {hi:g}.")
    return float(v)


def _shares(v, keys, hi, what):
    if not isinstance(v, dict) or not v or any(k not in keys for k in v):
        raise ValueError(f"{what} must be given for {', '.join(keys)} only.")
    out = {k: _num(n, 0, hi, f"Each of the {what.lower()}") for k, n in v.items()}
    if not sum(out.values()) > 0:
        raise ValueError(f"At least one of the {what.lower()} must be above zero.")
    return out


def _symbols(v, what):
    if not isinstance(v, list) or not all(isinstance(t, str) and _SYMBOL.fullmatch(t) for t in v):
        raise ValueError(f"{what} must be a list of symbols.")
    return list(dict.fromkeys(v))


def _custom_tiles(v):
    if not isinstance(v, list) or not all(isinstance(c, dict) and isinstance(c.get("ticker"), str) and _SYMBOL.fullmatch(c["ticker"])
                                          and isinstance(c.get("name"), str) and len(c["name"]) <= 100 for c in v):
        raise ValueError("Custom tiles must each have a symbol and a name.")
    return [{"ticker": c["ticker"], "name": c["name"]} for c in v]


def _text(pattern, what):
    def check(v):
        if not isinstance(v, str) or not pattern.fullmatch(v):
            raise ValueError(what)
        return v
    return check


def _regions(v):
    """At least one of the five regions, in the usual order."""
    if not isinstance(v, list) or not v or any(r not in REGIONS for r in v):
        raise ValueError(f"Follow at least one region, from: {', '.join(REGIONS)}.")
    return [r for r in REGIONS if r in v]


def _email(v):
    """An address, or empty for none."""
    if not isinstance(v, str) or len(v) > 254 or (v.strip() and not _EMAIL.fullmatch(v.strip())):
        raise ValueError("The alert email must be an address such as name@example.com.")
    return v.strip()


def _switch(what):
    def check(v):
        if not isinstance(v, bool):
            raise ValueError(f"{what} must be on or off.")
        return v
    return check


def _fund_costs(v):
    """Your own yearly cost per fund, from 0 to 5% (a fraction), where Yahoo has none or an old one."""
    if not isinstance(v, dict) or not all(isinstance(t, str) and _SYMBOL.fullmatch(t) for t in v):
        raise ValueError("Fund costs must be given per fund symbol.")
    return {t: _num(r, 0, 0.05, f"The yearly cost of {t}") for t, r in v.items()}


SETTING_CHECKS = {
    "base_currency": _text(_CURRENCY, "The base currency must be a three-letter code such as USD."),
    "risk_free_rate": lambda v: _num(v, -0.05, 0.3, "The risk-free rate"),
    "weights": lambda v: _shares(v, FACTOR_KEYS, 1, "Factor weights"),
    "targets": lambda v: _shares(v, TARGET_KEYS, 100, "Allocation targets"),
    "benchmark": _text(_SYMBOL, "The benchmark must be a symbol such as SPY."),
    "dashboard_tiles": lambda v: _symbols(v, "Dashboard tiles"),
    "custom_tiles": _custom_tiles,
    "core_target": lambda v: _num(v, 0, 100, "The core share"),
    "regions": _regions,
    "alert_email": _email,
    "email_alerts": _switch("Email alerts"),
    "backup_copy_dir": lambda v: _folder(v),
    "ai_privacy": _switch("Privacy"),
    "costs": lambda v: _costs(v),
    "max_holding": lambda v: _num(v, 1, 100, "The most in one holding"),
    "score_basis": lambda v: _choice(v, ("fixed", "sector"), "Scoring"),
    "fund_costs": _fund_costs,
    "plan": lambda v: {**DEFAULT_SETTINGS["plan"], **__import__("backend.plan", fromlist=["check"]).check(v)},
    "setup_dismissed": _switch("Hiding the checklist"),
    "tax_residence": lambda v: __import__("backend.taxlaw", fromlist=["check_residence"]).check_residence(v),
    "tax_options": lambda v: __import__("backend.taxlaw", fromlist=["check_options"]).check_options(v),
    "fund_tax": lambda v: __import__("backend.taxlaw", fromlist=["check_fund_tax"]).check_fund_tax(v),
}


def _choice(v, allowed, what):
    if v not in allowed:
        raise ValueError(f"{what} must be one of: {', '.join(allowed)}.")
    return v


def _costs(v):
    """Broker costs: a fixed fee per order (base currency), a percentage of the order, a currency conversion
    percentage, and the largest share of an order a fee may be before the order is left for later."""
    if not isinstance(v, dict) or any(k not in DEFAULT_SETTINGS["costs"] for k in v):
        raise ValueError("Costs are a fixed fee, a percentage, a currency conversion percentage and the most a fee may be of an order.")
    out = dict(DEFAULT_SETTINGS["costs"])
    out["fixed"] = _num(v.get("fixed", out["fixed"]), 0, 1000, "The fixed fee per order")
    out["pct"] = _num(v.get("pct", out["pct"]), 0, 0.05, "The fee as a share of the order")
    out["fx_pct"] = _num(v.get("fx_pct", out["fx_pct"]), 0, 0.05, "The currency conversion charge")
    out["max_drag"] = _num(v.get("max_drag", out["max_drag"]), 0.001, 0.2, "The most a fee may be of an order")
    return out


def _folder(v):
    """A second folder for backups: empty, or a full path on this computer (C:\\..., D:\\..., \\\\server\\share)."""
    v = ("" if v is None else str(v)).strip().strip('"')
    if not v:
        return ""
    if len(v) > 260 or not re.match(r"^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|/)", v) or any(c in v for c in '<>|?*"'):
        raise ValueError("The backup copy folder must be a full path, such as D:\\Backups\\ClearYield or your OneDrive folder.")
    return v


def check_settings(values):
    """The known settings in `values`, checked and tidied; unknown keys are dropped. Raises ValueError on a bad value."""
    if not isinstance(values, dict):
        raise ValueError("Settings must be an object.")
    return {k: SETTING_CHECKS[k](v) for k, v in values.items() if k in SETTING_CHECKS}


def get_settings():
    out = json.loads(json.dumps(DEFAULT_SETTINGS))
    for r in q("SELECT key, value FROM settings"):
        try:  # a value stored before these checks existed falls back to the default instead of breaking a page
            out.update(check_settings({r["key"]: json.loads(r["value"])}))
        except ValueError as e:
            log.warning("ignoring stored setting %s: %s", r["key"], e)
    return out


def set_settings(values: dict):
    for k, v in check_settings(values).items():
        x("INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)", (k, json.dumps(v)))
    return get_settings()
