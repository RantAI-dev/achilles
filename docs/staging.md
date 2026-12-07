# Staging runbook

Staging runs door 2 of the web app and the server from `main` on one VM on the office LAN. Vercel
stays the demo (door 1). This page covers the first install, deploys, rollback, backups, restore and
the first owner account. The design is in W1-10's pull request.

| What | Where |
| :--- | :--- |
| App and `/v1` | `https://192.168.18.171:8443` |
| S3 for presigned uploads and downloads | `https://192.168.18.171:8444` (its own origin, see `ACHILLES_S3_PUBLIC_ENDPOINT` in `docs/cutover.md`) |
| Scripts | `/opt/achilles-staging/bin/` |
| Deployed checkout of this repository | `/opt/achilles-staging/repo/` |
| Deploy state (`current-sha`, `previous-sha`, `failed-sha`, `pinned`, `release.env`, `last-deploy`, `last-backup`, `mail-links.log`) | `/opt/achilles-staging/state/` |
| Secrets (`staging.env`, `seaweedfs-s3.json`, `livekit.yaml`) | `/etc/achilles-staging/`, root only |
| Database dumps | `/var/backups/achilles-staging/`, root only |
| Compose project | `achilles-staging` |

## How a merge reaches staging

1. A push to `main` runs the `ci` workflow.
2. When `ci` passes, `.github/workflows/staging-images.yml` builds two images from that commit and
   pushes them to GitHub Container Registry with the tag `sha-<commit>`:
   `ghcr.io/rantai-dev/achilles-server` (root `Dockerfile`) and `ghcr.io/rantai-dev/achilles-web`
   (Caddy with the `VITE_API_MODE=api`, `VITE_HYBRID_DEMO=false` build). It then moves the
   `staging` tag on both, but only if the commit is still the tip of `main`.
3. Every 3 minutes `achilles-staging-deploy.timer` on the VM runs `deploy.sh`. It reads the commit
   from the `staging` server image's `org.opencontainers.image.revision` label. When the commit is
   new and descends from the deployed one, it fetches that commit into `repo/`, pulls both
   `sha-<commit>` images, dumps the database to `pre-deploy-<time>-<commit>.dump`, runs
   `achilles-server migrate`, restarts the stack, and checks `/ready` and `/` through Caddy.

GitHub never connects to the VM. The VM pulls with a read-only registry login.

A deploy that fails before `migrate` puts the previous release back and retries on the next tick.
A deploy that fails at or after `migrate` leaves the new release running, writes the commit to
`state/failed-sha`, and is not retried. The service shows as failed in `systemctl --failed`.

## First install

Run these on the VM as the owner. Nothing here prints a secret.

```bash
sudo git clone --filter=blob:none https://github.com/RantAI-dev/achilles.git /opt/achilles-staging/repo
sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh
```

`install.sh` creates the directories, generates the database password and the S3 keys into
`/etc/achilles-staging/staging.env` (mode 600) when that file does not exist, installs the scripts
and the systemd units, starts the firewall unit and the backup timer, and allows TCP 8443 and 8444
from the LAN. It does not start the deploy timer.

Every run, first or not, also appends any missing LiveKit line to `staging.env`
(`ACHILLES_LIVEKIT_API_KEY`, `ACHILLES_LIVEKIT_API_SECRET`, `ACHILLES_LIVEKIT_UID`) without touching
the lines already there, renders `/etc/achilles-staging/livekit.yaml` (mode 600, owned by the LiveKit
uid) from it, allows TCP 7881 and UDP 7882 from the LAN, and reloads the firewall unit so new rules
apply on a host where it already runs. `install.sh --dry-run` prints each step without changing
anything and never prints a secret.

Log in to the registry once, as root, with the read-only token. The token is read from the
terminal, so it stays out of the shell history:

```bash
sudo docker login ghcr.io -u <github-user> --password-stdin
```

Paste the token, press Enter, then Ctrl-D. Docker stores it in `/root/.docker/config.json`
(mode 600). Then start the deploy timer and run the first deploy at once:

```bash
sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh --start
sudo systemctl start achilles-staging-deploy.service
sudo /opt/achilles-staging/bin/smoke-s3.sh
```

`smoke-s3.sh` uploads, reads back and deletes a probe object through `:8444` with a SigV4
signature, which proves Caddy passes the `Host` header unchanged, and checks `/ready` on `:8443`.

Ask the office network admin to reserve `192.168.18.171` for this VM in DHCP. The app origin, the
S3 origin and the certificate all use that address.

## Trust the staging certificate

Caddy signs both origins with its own local CA (`tls internal`), so the session cookie keeps its
`Secure` flag. Every device that opens staging must trust that CA once. Clicking through the
browser warning is not enough: the browser then blocks the upload and download calls to `:8444`
without a prompt.

Copy the root certificate off the VM:

```bash
sudo docker cp achilles-staging-caddy-1:/var/lib/caddy/data/caddy/pki/authorities/local/root.crt ./achilles-staging-root.crt
```

Install it on each device as a trusted root CA: on macOS with Keychain Access (System keychain,
"Always Trust"), on Windows with `certutil -addstore -f ROOT achilles-staging-root.crt`, on Ubuntu
by copying it to `/usr/local/share/ca-certificates/` and running `sudo update-ca-certificates`.
Firefox keeps its own store: Settings, Certificates, Import. The CA lives in the `caddy-data`
volume; deleting that volume creates a new CA that every device must trust again.

## First owner account

```bash
sudo /opt/achilles-staging/bin/bootstrap.sh --org "<org name>" --owner <email>
```

It prints one invite link. Send it to the owner over a private channel; anyone with the link can
set the password. Never run `seed-dev` on staging. The stack sets `ACHILLES_ENV=staging`, so
`seed-dev` refuses to run there.

The WebSocket at `/v1/ws` goes through the same Caddy route as the rest of `/v1`. With
`ACHILLES_WS_ALLOWED_ORIGINS` unset, the server allows the web origin, which is the staging origin.

## Invite links

Wave 1 has no email delivery: an invite or password reset link exists only in the server log.
Invite people through Admin in the app, then run this and send each link over a private channel;
anyone with a link can set the password:

```bash
sudo /opt/achilles-staging/bin/invite-links.sh
```

It prints one line per unused link: the time the token was created, its kind (invite or password
reset), the email the link belongs to, and the link itself, oldest first. A link whose token is
already used or expired does not appear. The script reads the container logs and the database the
same way the other scripts do, and it prints to your terminal only, never to the journal.

Links survive a deploy, rollback or restore. Before one of those scripts brings the stack up, it
first copies the mail-delivery lines from the server container's log to
`/opt/achilles-staging/state/mail-links.log` (root only, like the rest of `state/`; saved lines
older than an invite's seven-day validity are dropped). A failed copy only logs a warning — it
never fails the deploy and never prints a link to the journal. `invite-links.sh` reads that file
together with the live container log, so a link made before a merge still prints after the deploy.

## Day to day

```bash
systemctl list-timers 'achilles-staging-*'           # next deploy check and next backup
sudo cat /opt/achilles-staging/state/last-deploy     # time, commit, result
sudo journalctl -u achilles-staging-deploy.service -n 50
sudo systemctl start achilles-staging-deploy.service # deploy now instead of waiting
sudo /opt/achilles-staging/bin/deploy.sh --retry     # allow a commit in failed-sha again
```

Invite and reset links are written to the server log in Wave 1; `invite-links.sh` lists the unused
ones with their emails (see Invite links). Only root and members of the `docker` group can read
container logs, so keep the owner as the only member of `docker` and of `sudo`. The deploy and
backup scripts never print container logs to the journal. To read the server log:

```bash
sudo docker logs --tail 100 achilles-staging-server-1
```

## Roll back

```bash
sudo /opt/achilles-staging/bin/rollback.sh          # see below for which commit it picks
sudo /opt/achilles-staging/bin/rollback.sh <commit> # a specific commit
```

With no argument, `rollback.sh` goes back to `current-sha` when a deploy failed at or after
`migrate`, and to `previous-sha` otherwise. It never runs `migrate`. It writes the release it leaves
to `state/failed-sha`, so that release is not deployed again on its own, and it writes
`state/pinned`, which stops the timer from deploying anything new. If the target does not start,
it brings the release that was running back up and changes no state. When `main` is fixed:

```bash
sudo /opt/achilles-staging/bin/deploy.sh --unpin
```

A newer commit on `main` then deploys as usual. To deploy the rolled-back release again, run
`deploy.sh --retry` first.

Migrations only go forward, so the older server runs against the newer schema. That works while
migrations only add. If the new migration broke the older server, restore the dump taken before it
(next section) after rolling back.

## Backups and the restore test

`achilles-staging-backup.timer` runs `backup.sh` daily at 02:30 VM time. It dumps the database to
`/var/backups/achilles-staging/achilles-<time>.dump`, then restores that file into a throwaway
PostgreSQL container with no network and compares it with the live database: the tables, the applied
migrations, the extensions, and the number of indexes and constraints must match, and
`organizations` and `users` must have rows when the live tables have rows. Only after that passes
does it delete daily dumps older than 14 days and keep the 10 newest pre-deploy dumps. A failed
dump or a failed check fails `achilles-staging-backup.service`.

```bash
sudo cat /opt/achilles-staging/state/last-backup
sudo systemctl start achilles-staging-backup.service       # back up and test now
sudo /opt/achilles-staging/bin/backup.sh --test-only <dump> # test one file
```

Uploaded files (the SeaweedFS volume) are not backed up, and dumps stay on the VM's own disk.
Off-site copies come later.

## Restore

```bash
sudo /opt/achilles-staging/bin/restore.sh /var/backups/achilles-staging/<file>.dump
```

`restore.sh` first checks the dump with `pg_restore --list` inside the postgres container; if it is
not a readable dump, it aborts and the database and server are untouched. `--list` reads only the
dump's header and table of contents, so a truncated file can pass it — the real restore therefore
runs into a scratch database first. The script stops the server, restores the dump into
`achilles_restore` with `--exit-on-error`, and only when that succeeds renames the live `achilles`
to `achilles_prev_<time>`, renames `achilles_restore` to `achilles`, and starts the server again.
If any step fails, the scratch database is dropped, the server starts again, and the live
`achilles` is exactly as it was. The newest `achilles_prev_<time>` is kept — rename it back to
`achilles` to undo a restore — and pre-restore databases from earlier runs are dropped. Restoring a
pre-deploy dump after a rollback puts the schema back to what the older server expects.

## Network

Only Caddy publishes ports, on `192.168.18.171`: 8443 and 8444. PostgreSQL, SeaweedFS and the
server have no published port. Docker's published ports skip `ufw`, so
`achilles-staging-firewall.service` keeps a chain `ACHILLES-STAGING` and sends traffic to it from the
first three rules of `DOCKER-USER`, one per target:

| Target | Address | Ports |
| :--- | :--- | :--- |
| Caddy | `10.203.71.10` | TCP 8443, 8444 |
| LiveKit media over TCP, when UDP is blocked | `10.203.71.240` | TCP 7881 |
| LiveKit media over UDP | `10.203.71.240` | UDP 7882 |

The LiveKit rules match nothing until a LiveKit container runs at that address. The jumps match
every interface, so traffic arriving on a future VPN or a second NIC is filtered too, and inside the
chain only established or related traffic, `192.168.18.0/24`, and the compose network's own subnet
`10.203.71.0/24` (containers reaching Caddy through the host, such as the server dialing the S3
public endpoint) are allowed; everything else is dropped. `firewall.sh` adds the new rules before it
deletes old ones, so `DOCKER-USER` always has a jump while it reconciles, and `install.sh` applies a
change with `systemctl reload-or-restart`: a plain `restart` would run `firewall.sh --remove` first and
leave the ports open until the start finished. Print the rules without root with
`/opt/achilles-staging/bin/firewall.sh --print --cidr 192.168.18.0/24`. Ports 80
and 443 stay free for another project's staging, and SSH never matches the jump. Check the rules
with `sudo /opt/achilles-staging/bin/firewall.sh --check`.

Browsers send a cookie to every port of a host, so another project served from the same IP would
receive `achilles_session`. Give a second project its own host name before it shares this VM.

## LiveKit preparation (one manual step)

Meetings need LiveKit keys, its config file and its firewall rules on the VM before LiveKit is added
to `compose.yaml`. After the change that adds them merges to `main`, wait until `last-deploy` shows
that commit (the deploy moves `repo/` to it), then run once:

```bash
sudo cat /opt/achilles-staging/state/last-deploy
sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh --start
sudo /opt/achilles-staging/bin/firewall.sh --check                # exits 0
sudo grep -c '^ACHILLES_LIVEKIT_' /etc/achilles-staging/staging.env # prints 3
```

The change that adds LiveKit to `compose.yaml` must not merge before this has run: its Compose file
reads these variables and mounts `livekit.yaml`, and the deploy would fail without them.

## Changing the stack

`compose.yaml`, `Caddyfile` and `deploy/local/init-s3.sh` are read from the deployed commit, so a
change to them reaches staging with the next deploy. The scripts in `/opt/achilles-staging/bin/` and
the systemd units change only when the owner runs `install.sh` again from `repo/`:

```bash
sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh --start
```
