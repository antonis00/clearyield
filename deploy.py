"""Send this version to the deployed copy:  python deploy.py

Pushes main, which starts the code tests on GitHub (CI), runs every offline check here meanwhile, and only when both pass
for that exact commit moves the `live` branch to it, which the deployed copy follows (backend/update.py). If a check fails in either
place, or CI gives no answer, the deployed copy stays as it is. Needs the GitHub CLI (`gh`), signed in.
`--ci-only` pushes main and waits for CI without moving `live`."""
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CI_WAIT = 75 * 60  # seconds


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()


def ci_result(commit):
    """CI's conclusion for a commit ("success", "failure"...), "" while it runs, None when there's no run yet."""
    r = subprocess.run(["gh", "run", "list", "--commit", commit, "--workflow", "ci.yml", "--limit", "1", "--json", "status,conclusion,url"],
                       cwd=ROOT, capture_output=True, text=True)
    if r.returncode:
        print((r.stderr or r.stdout).strip()[:200], flush=True)  # the network, say: asked again
        return None
    runs = json.loads(r.stdout or "[]")
    if not runs:
        return None
    if runs[0]["status"] != "completed":
        return ""
    print(runs[0]["url"], flush=True)
    return runs[0]["conclusion"]


def wait_for_ci(commit):
    end = time.time() + CI_WAIT
    print(f"Waiting for CI on {commit[:7]}...", flush=True)
    while time.time() < end:
        got = ci_result(commit)
        if got:
            return got
        time.sleep(20)
    return "no answer in time"


def main():
    if git("rev-parse", "--abbrev-ref", "HEAD") != "main" or git("status", "--porcelain"):
        sys.exit("Not deployed: commit everything on main first.")
    commit = git("rev-parse", "HEAD")
    git("push", "origin", f"{commit}:refs/heads/main")
    if "--ci-only" not in sys.argv:
        if subprocess.run([sys.executable, str(ROOT / "tests" / "run_all.py"), "--offline"], cwd=ROOT).returncode:
            sys.exit("Not deployed: a check failed.")
        if git("rev-parse", "HEAD") != commit or git("status", "--porcelain"):
            sys.exit("Not deployed: the code changed while the checks ran.")
    got = wait_for_ci(commit)
    print(f"CI on {commit[:7]}: {got}", flush=True)
    if got != "success":
        sys.exit("Not deployed: CI didn't pass. The deployed copy is unchanged.")
    if "--ci-only" in sys.argv:
        return
    git("push", "origin", f"{commit}:refs/heads/live")
    print(f"Deployed {commit[:7]}: the server picks it up within about five minutes.")


if __name__ == "__main__":
    main()
