"""Automatic updates for the computer ClearYield is deployed on:  python -m backend.update --install  (--remove)

Every few minutes a scheduled task runs this: it fetches the `live` branch (deploy.py pushes it once the tests pass)
and, when that's ahead, copies the database, stops the app, moves to the new code, installs changed packages and starts
it again. A version that doesn't start is undone and not tried again. Only ever fast-forwards, and leaves a copy with
local changes or commits alone. Standard library only, so a broken package can't break it. Log: data/update.log."""
import contextlib
import datetime as dt
import os
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BRANCH, EVERY_MINUTES, KEEP_COPIES, TASK = "live", 5, 5, "ClearYield update"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def setting(root, name, default=""):
    """An environment value, else the same name in .env."""
    if os.environ.get(name):
        return os.environ[name]
    env = root / ".env"
    for line in env.read_text(encoding="utf-8-sig").splitlines() if env.exists() else []:
        k, _, v = line.partition("=")
        if k.strip() == name and v.strip():
            return v.strip().strip("\"'")
    return default


class Updater:
    def __init__(self, root=ROOT):
        self.root = Path(root)
        self.port = int(os.environ.get("CLEARYIELD_PORT") or 8001)  # as backend.background reads it
        self.data = self.root / "data"
        self.failed = self.data / "update-failed.txt"

    def log(self, text):
        self.data.mkdir(parents=True, exist_ok=True)
        path = self.data / "update.log"
        if path.exists() and path.stat().st_size > 1_000_000:
            path.replace(path.with_name("update.log.1"))
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {text}\n")
        if sys.stdout:
            print(text)

    def run(self, *cmd, timeout=300):
        r = subprocess.run(cmd, cwd=self.root, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=timeout, stdin=subprocess.DEVNULL, creationflags=NO_WINDOW,
                           env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
        if r.returncode:
            raise RuntimeError(f"{' '.join(map(str, cmd[:3]))}: {(r.stderr or r.stdout).strip()[-400:]}")
        return r.stdout.strip()

    def git(self, *args):
        return self.run("git", *args)

    # ---- the app
    def _ask(self, path, post=False):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", method="POST" if post else "GET")
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code  # "sign in first" is an answer too
        except OSError:
            return None

    def answering(self):
        code = self._ask("/api/meta")
        return code is not None and code < 500

    def _until(self, wanted, seconds):
        end = time.time() + seconds
        while time.time() < end:
            if self.answering() == wanted:
                return True
            time.sleep(1)
        return False

    def stop(self):
        self._ask("/api/stop", post=True)
        return self._until(False, 30)

    def start(self):
        if os.name == "nt":
            w = Path(sys.executable).with_name("pythonw.exe")
            cmd, base = [str(w if w.exists() else sys.executable), "-m", "backend.background"], subprocess.DETACHED_PROCESS
            for flags in (base | subprocess.CREATE_BREAKAWAY_FROM_JOB, base):  # outlives the scheduled task
                try:
                    subprocess.Popen(cmd, cwd=self.root, creationflags=flags, close_fds=True)
                    break
                except OSError:
                    continue
        else:
            subprocess.Popen([sys.executable, "-m", "backend.background"], cwd=self.root, start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return self._until(True, 90)

    def install(self):
        self.run(sys.executable, "-m", "pip", "install", "-q", "-r", "requirements.txt", "-c", "requirements.lock", timeout=1200)
        for name in ("requirements.txt", "requirements.lock"):  # run.bat's own record of what's installed
            kept = self.root / ".venv" / (name.removesuffix(".txt") + ".installed")
            if kept.parent.exists():
                kept.write_bytes((self.root / name).read_bytes())

    def copy_database(self):
        db = Path(setting(self.root, "CLEARYIELD_DB", str(self.data / "clearyield.db")))
        db = db if db.is_absolute() else self.root / db
        if not db.exists():
            return
        folder = db.parent / "backups" / "before-update"
        folder.mkdir(parents=True, exist_ok=True)
        with contextlib.closing(sqlite3.connect(db)) as a, contextlib.closing(sqlite3.connect(folder / f"{dt.datetime.now():%Y-%m-%d-%H%M%S}.db")) as b:
            a.backup(b)
        for old in sorted(folder.glob("*.db"), reverse=True)[KEEP_COPIES:]:
            old.unlink()

    # ---- one check
    def check(self):
        """Returns "current", "skipped", "updated" or "undone"."""
        self.git("fetch", "-q", "origin", f"+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}")
        old, new = self.git("rev-parse", "HEAD"), self.git("rev-parse", f"origin/{BRANCH}")
        if old == new or (self.failed.exists() and self.failed.read_text().strip() == new):
            return "current"
        base = self.git("merge-base", old, new)
        if base == new:
            return "current"  # already past it
        if base != old or self.git("status", "--porcelain", "--untracked-files=no"):
            self.log("Not updating: this copy has its own commits or changed files.")
            return "skipped"
        self.log(f"Updating {old[:7]} to {new[:7]}")
        self.copy_database()
        if self.answering() and not self.stop():
            self.log("Not updating: the app didn't stop.")
            return "skipped"
        packages = bool(self.git("diff", "--name-only", old, new, "--", "requirements.txt", "requirements.lock"))
        try:
            self.git("merge", "--ff-only", "-q", new)
            if packages:
                self.install()
            if not self.start():
                raise RuntimeError("the new version didn't start")
        except Exception as e:
            self.log(f"Undoing {new[:7]}: {e}")
            self.failed.write_text(new)
            if self.answering():
                self.stop()
            self.git("reset", "--hard", "-q", old)
            try:
                if packages:
                    self.install()
            finally:
                back = self.start()
            self.log(f"Back on {old[:7]}" if back else f"Back on {old[:7]}, but it isn't answering: see data/server.log")
            return "undone"
        self.log(f"Now on {new[:7]}")
        return "updated"


def schedule(remove=False):
    if os.name != "nt":
        raise SystemExit(f"On Linux, add to crontab:  */{EVERY_MINUTES} * * * * cd {ROOT} && {sys.executable} -m backend.update")
    if remove:
        ps = f"Unregister-ScheduledTask -TaskName '{TASK}' -Confirm:$false"
    else:
        q = lambda v: "'" + str(v).replace("'", "''") + "'"  # noqa: E731
        w = Path(sys.executable).with_name("pythonw.exe")
        ps = (f"$a = New-ScheduledTaskAction -Execute {q(w if w.exists() else sys.executable)} -Argument '-m backend.update' -WorkingDirectory {q(ROOT)}; "
              f"$t = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes {EVERY_MINUTES}); "
              "$s = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries "
              "-StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1); "
              f"Register-ScheduledTask -TaskName '{TASK}' -Action $a -Trigger $t -Settings $s -Force | Out-Null")
    r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + ps], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit((r.stderr or r.stdout).strip())
    print("Automatic updates are off." if remove else f"Automatic updates are on: checked every {EVERY_MINUTES} minutes.")


def main(args):
    if "--install" in args or "--remove" in args:
        return schedule("--remove" in args)
    u = Updater()
    try:
        result = u.check()
        if sys.stdout:
            print(result)
    except Exception as e:  # offline, say: the next check tries again
        u.log(f"Check failed: {e}")


if __name__ == "__main__":
    main(sys.argv[1:])
