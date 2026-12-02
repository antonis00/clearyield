"""An optional password, for opening ClearYield from your other devices (CLEARYIELD_HOST in .env).

Set it on the computer running the app:  python -m backend.auth     (--remove takes it off)

Kept beside the database in password.json: a salted scrypt hash, never the password, and the secret that signs
sessions. Neither is in a backup. Setting a new password makes a new secret, which signs every device out."""
import base64
import getpass
import hashlib
import hmac
import json
import os
import secrets
import sys
import threading
import time

from . import db

COOKIE = "clearyield_session"
SESSION_DAYS = 30
MIN_LENGTH = 10
MAX_LENGTH = 200
MAX_FAILS, LOCK_SECONDS = 5, 60  # wrong passwords in a row, then a wait
_SCRYPT = {"n": 2 ** 15, "r": 8, "p": 1, "maxmem": 64 * 1024 * 1024}
_lock = threading.Lock()
_fails = {"count": 0, "until": 0.0}


def path():
    return db.DB_PATH.parent / "password.json"


def _hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, **_SCRYPT)


def _load():
    """The stored hash and secret, or None when no password is set. A file that can't be read raises, so a damaged
    one never opens the app."""
    try:
        d = json.loads(path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    return {k: base64.b64decode(d[k]) for k in ("salt", "hash", "secret")}


def enabled():
    return path().exists()


def set_password(password):
    if not MIN_LENGTH <= len(password) <= MAX_LENGTH:
        raise ValueError(f"Use {MIN_LENGTH} to {MAX_LENGTH} characters.")
    salt = secrets.token_bytes(16)
    d = {"salt": salt, "hash": _hash(password, salt), "secret": secrets.token_bytes(32)}
    path().parent.mkdir(parents=True, exist_ok=True)
    tmp = path().with_suffix(".tmp")
    tmp.write_text(json.dumps({k: base64.b64encode(v).decode() for k, v in d.items()}), encoding="utf-8")
    os.replace(tmp, path())


def wait():
    """Seconds until another try is allowed."""
    return max(0, int(_fails["until"] - time.time() + 0.999))


def check(password):
    """True for the right password. One try at a time, so many at once can't get round the wait."""
    with _lock:
        if wait():
            return False
        d = _load()
        good = bool(d) and len(password) <= MAX_LENGTH and hmac.compare_digest(_hash(password, d["salt"]), d["hash"])
        if good:
            _fails.update(count=0, until=0.0)
        else:
            _fails["count"] += 1
            if _fails["count"] >= MAX_FAILS:
                _fails.update(count=0, until=time.time() + LOCK_SECONDS)
        return good


def _sign(expires, secret):
    return hmac.new(secret, str(expires).encode(), hashlib.sha256).hexdigest()


def session():
    expires = int(time.time()) + SESSION_DAYS * 86400
    return f"{expires}.{_sign(expires, _load()['secret'])}"


def valid(cookie):
    d = _load()
    expires, _, sig = (cookie or "").partition(".")
    if not d or not (expires.isascii() and expires.isdigit() and len(expires) < 12) or not sig.isascii():
        return False
    return hmac.compare_digest(sig, _sign(expires, d["secret"])) and int(expires) > time.time()


def page(message=""):
    """The sign-in page. `message` is always one of ours, never text from the request."""
    note = f'<p class="warn" role="alert">{message}</p>' if message else ""
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>ClearYield</title>
<link rel="icon" href="/favicon.ico"><script src="/static/theme.js"></script>
<link rel="stylesheet" href="/static/styles.css"></head>
<body style="display:block"><main style="max-width:340px;margin:16vh auto 0;padding:0 16px">
<div class="card"><h2>ClearYield</h2>{note}
<form method="post" action="/login"><label for="pw">Password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus
 maxlength="{MAX_LENGTH}" style="width:100%;margin:6px 0 14px">
<button class="btn primary" type="submit" style="width:100%">Sign in</button></form></div></main></body></html>"""


def main():
    if "--remove" in sys.argv:
        path().unlink(missing_ok=True)
        print("Password removed. Other devices can no longer open ClearYield; this computer needs no password.")
        return
    password = getpass.getpass(f"New password ({MIN_LENGTH} characters or more; it won't show as you type): ")
    if password != getpass.getpass("The same again: "):
        sys.exit("They don't match. Nothing changed.")
    try:
        set_password(password)
    except ValueError as e:
        sys.exit(str(e))
    print("Password set. Every device has to sign in with it.")


if __name__ == "__main__":
    main()
