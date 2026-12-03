"""Send this version to the deployed copy:  python deploy.py

Runs every offline check, then pushes main and moves the `live` branch to it, which the deployed copy follows
(backend/update.py). Nothing is sent if a check fails or anything isn't committed."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()


if git("rev-parse", "--abbrev-ref", "HEAD") != "main" or git("status", "--porcelain"):
    sys.exit("Not deployed: commit everything on main first.")
commit = git("rev-parse", "HEAD")
if subprocess.run([sys.executable, str(ROOT / "tests" / "run_all.py"), "--offline"], cwd=ROOT).returncode:
    sys.exit("Not deployed: a check failed.")
if git("rev-parse", "HEAD") != commit or git("status", "--porcelain"):
    sys.exit("Not deployed: the code changed while the checks ran.")
git("push", "origin", f"{commit}:refs/heads/main", f"{commit}:refs/heads/live")
print(f"Deployed {commit[:7]}: the server picks it up within about five minutes.")
