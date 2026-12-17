# Hosting ClearYield on a Linux server

This is an extra way to run ClearYield: on a rented Linux server (a VPS) with your own domain, open to the
internet behind its password. The Windows setup (`run.bat`, `backend/update.py`, `deploy.py`) is unchanged.

Verilo can share the same server. Renting the server, setting it up, and pointing the domain at it are in Verilo's
guide (`hosting/HOSTING.md` in the Verilo repo, steps 1 to 3); do those first. In short: Ubuntu 24.04, Docker,
a firewall that lets in only SSH, 80 and 443, and an `A` record `clearyield` pointing at the server. Alone,
ClearYield needs little: 2 vCPU and 2 GB of memory should do (it used about 80 MB idle in a test with demo data;
the daily scoring of 400 stocks needs more).

## What runs

| Service | What it is | Reachable from |
|---|---|---|
| `proxy` (Caddy) | HTTPS for every app on the server, with free certificates from Let's Encrypt | the internet (ports 80, 443) |
| `clearyield` | the app (`uvicorn backend.main:app`), with its data in `data/` as on Windows | the proxy only |

The alert checks and the background scoring run inside the app, as on Windows.

## Install

As the `deploy` user on the server:

```sh
git clone https://github.com/antonis00/clearyield.git ~/clearyield
cd ~/clearyield
git checkout linux-hosting                  # until this branch is merged; then follow live (below)
cp .env.example .env && nano .env           # your AI, SMTP and other settings, as on Windows
```

In `.env`, set `CLEARYIELD_HOST` to ClearYield's domain, without `https://`:

```
CLEARYIELD_HOST=clearyield.yourdomain.com
```

Then:

```sh
ACME_EMAIL=you@yourdomain.com hosting/deploy.sh     # ACME_EMAIL only the first time on this server
docker compose -f hosting/compose.yaml exec clearyield python -m backend.auth   # set the password
```

Until a password is set, ClearYield refuses every visit through the proxy ("Set a password first").

## Moving from home-server

1. **On home-server**, stop ClearYield and its updates, so the database is complete and closed:

   ```powershell
   Stop-ScheduledTask -TaskName "ClearYield update"
   Stop-ScheduledTask -TaskName server-clearyield
   ```

2. Copy the data folder and the settings to the server (from home-server's ClearYield folder):

   ```powershell
   scp data\clearyield.db deploy@SERVER_IP:~/clearyield/data/
   # and data\clearyield.db-wal too, if that file is there
   scp -r data\backups deploy@SERVER_IP:~/clearyield/data/
   scp .env deploy@SERVER_IP:~/clearyield/.env.home
   ```

   `clearyield-cache.db` (market data) can stay behind: the app downloads it again. `password.json` too: set a new
   password on the server instead, since the app is now on the internet.

3. **On the server**, take your settings from `.env.home` into `.env` (keep `CLEARYIELD_HOST` as the domain; leave
   out `SSL_CERT_FILE` if it's there), then:

   ```sh
   hosting/deploy.sh --no-pull
   docker compose -f hosting/compose.yaml exec clearyield python -m backend.auth
   ```

4. Open `https://clearyield.yourdomain.com`, sign in, and check the portfolio, journal and alerts. Send a test alert
   email from Settings.

5. Disable the tasks on home-server so they don't start again after a restart:
   `Disable-ScheduledTask -TaskName server-clearyield` and the same for `"ClearYield update"`.
   Keep home-server's `data` folder until the server has run well for a week or two.

## Automatic updates

On Windows, `backend/update.py` follows the `live` branch every five minutes. Here, cron does the same with
`deploy.sh --if-changed`: it updates only when the branch has moved, backs up first, and undoes a version that
doesn't answer (and doesn't try that version again). `deploy.py` on the dev PC moves `live` as before.

Once this branch is merged and the server follows `live` (`git checkout live`), add with `crontab -e`:

```
*/5 * * * * cd ~/clearyield && hosting/deploy.sh --if-changed >> data/update.log 2>&1
```

## Backups

ClearYield still makes its own daily backups in `data/backups/`. For a copy outside the data folder too, add with
`crontab -e`:

```
45 3 * * * cd ~/clearyield && hosting/backup.sh >> ~/backups/clearyield.log 2>&1
```

It copies the database safely while the app runs into `~/backups/clearyield/` and keeps the last 14. `deploy.sh`
makes one before each update too. They are all on the same server: copy them elsewhere now and then.

To restore one: stop the app (`docker compose -f hosting/compose.yaml stop`), unzip the file over
`data/clearyield.db` (`gunzip -c <file>.db.gz > data/clearyield.db`), remove `data/clearyield.db-wal` and
`data/clearyield.db-shm` if they're there, then `hosting/deploy.sh --no-pull`.

## Before going public

Today ClearYield is only on your tailnet. On the internet anyone can reach its sign-in page:

- **Use a long password** (a sentence of four or more words). It's the only thing between the internet and your
  portfolio.
- **The lockout is for everyone:** after five wrong tries ClearYield waits a minute, whoever is trying. Someone
  guessing can keep you out a minute at a time; your data stays safe. If it happens, block their address
  (`docker compose -f ~/proxy/compose.yaml logs caddy` shows it).
- **Sessions last 30 days** on each device. Setting a new password signs every device out.
- **Nothing secret is in this public repo:** the keys and passwords are in `.env` and `data/`, which git ignores.

## Day to day

```sh
cd ~/clearyield
hosting/deploy.sh                                          # update now
docker compose -f hosting/compose.yaml logs -f clearyield  # the app's log
docker compose -f hosting/compose.yaml restart             # restart it
```
