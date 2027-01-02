# Staging runbook

Staging runs door 2 of the web app and the server from `main` on one VM on the office LAN. Vercel
stays the demo (door 1). This page covers the first install, deploys, rollback, backups, restore and
the first owner account. The design is in W1-10's pull request.

| What | Where |
| :--- | :--- |
| App and `/v1` | `https://192.168.18.171:8443` |
| LiveKit signalling (`/rtc`, proxied by Caddy) | `wss://192.168.18.171:8443/rtc` |
| LiveKit media | `192.168.18.171` TCP 7881 and UDP 7882 |
| S3 for presigned uploads and downloads | Local mode: `https://192.168.18.171:8444` (its own origin, see `ACHILLES_S3_PUBLIC_ENDPOINT` in `docs/cutover.md`). External mode (Cloudflare R2): the R2 endpoint in `staging.env`, see "External S3 (Cloudflare R2)" below. |
| Scripts | `/opt/achilles-staging/bin/` |
| Deployed checkout of this repository | `/opt/achilles-staging/repo/` |
| Deploy state (`current-sha`, `previous-sha`, `failed-sha`, `pinned`, `release.env`, `last-deploy`, `last-backup`, `mail-links.log`) | `/opt/achilles-staging/state/` |
| Secrets (`staging.env`, `seaweedfs-s3.json`, `livekit.yaml`; plus `valkey.conf` and `egress.yaml` when `ACHILLES_LIVEKIT_EGRESS_ENABLED=true`) | `/etc/achilles-staging/`, root only |
| Database dumps | `/var/backups/achilles-staging/`, root only |
| Compose project | `achilles-staging` |

## How a merge reaches staging

1. A push to `main` runs the `ci` workflow.
2. When `ci` passes, `.github/workflows/staging-images.yml` builds two images from that commit and
   pushes them to GitHub Container Registry with the tag `sha-<commit>`:
   `ghcr.io/rantai-dev/achilles-server` (root `Dockerfile`) and `ghcr.io/rantai-dev/achilles-web`
   (non-root Caddy on `:8080` with `read_only: true`, serving the `VITE_API_MODE=api`,
   `VITE_HYBRID_DEMO=false` bundle using `deploy/staging/web.Caddyfile`). It then moves the
   `staging` tag on both, but only if the commit is still the tip of `main`.
3. Every 3 minutes `achilles-staging-deploy.timer` on the VM runs `deploy.sh`. It reads the commit
   from the `staging` server image's `org.opencontainers.image.revision` label. When the commit is
   new and descends from the deployed one, it fetches that commit into `repo/`, pulls both
   `sha-<commit>` images, checks whether any running media service would restart (deferring while
   live meetings or recordings are active; see "Live-media deploys and edge reloads"), dumps the
   database to `pre-deploy-<time>-<commit>.dump`, validates `deploy/staging/edge/Caddyfile` offline,
   runs `achilles-server migrate`, updates the stack (`caddy` stays up on routine app commits),
   reloads `edge/Caddyfile` via Caddy's local admin socket (`127.0.0.1:2019`), and checks `/ready`
   and `/` through Caddy.

GitHub never connects to the VM. The VM pulls with a read-only registry login.

A deploy that fails before `migrate` puts the previous release back and retries on the next tick.
A deploy that fails at or after `migrate` leaves the new release running, writes the commit to
`state/failed-sha`, and is not retried. The service shows as failed in `systemctl --failed`. A failed
`migrate` also writes its last 20 lines to the journal, prefixed `achilles-staging: migrate:`: the
error and the migrations log, never the database URL (it reaches the container through the
environment) and never an invite link (only the running server sends mail).

Every scripted `docker compose run` gets `</dev/null`: `compose run` hands its stdin to the
container, so a script run from a terminal or a pipe would otherwise pass that input to `migrate` or
`bootstrap`.

### Live-media deploys and edge reloads

Edge TLS and routing run in a dedicated `caddy` container (`caddy:2.11.9-alpine` pinned by `@sha256`
digest in `compose.yaml`, with no `depends_on`, mounting `./edge` to `/etc/caddy`), separate from
the `web` SPA container (`achilles-web`).

- **Routine app deploys (`server`, `web`, `edge/Caddyfile` reload):** `caddy` keeps its container ID
  and open connections. `deploy.sh` validates `deploy/staging/edge/Caddyfile` offline before
  `migrate`, recreates only `server` and `web`, and runs `caddy reload` over `127.0.0.1:2019`
  (`lb_try_duration 20s` bridges brief upstream restarts; `stream_close_delay` allows `4h` on
  `/rtc` and `1h` on `/v1/*`). Live meetings and Egress recordings keep running with zero audio gap.
- **Media-changing deploys (`caddy`, `livekit` or `media`, `egress`, `valkey`, `seaweedfs`):** before dumping or
  migrating, `deploy.sh` inspects each running media service's `com.docker.compose.config-hash`
  against the target commit's `compose.yaml` without mutating `repo/` or `state/release.env`. If a
  running media service would restart or be removed while the media server has active participants,
  or while an Egress job or a recording runs (or `unknown` if that cannot be read), `deploy.sh` records
  `state/media-wait-since` (`<epoch> <current-sha>`) and defers (`state/last-deploy` ends in
  `deferred-media`) up to `ACHILLES_MEDIA_WAIT_MINUTES` in `staging.env` (default `120`; `0`
  disables waiting). Once the window expires, the deploy proceeds with a warning and records
  `ok media-wait-timeout`.
- **Operator commands:**
  - `sudo /opt/achilles-staging/bin/deploy.sh --media-status` — prints live media session count
    (`sessions=...`) and any changing media services with running vs target config hashes without
    modifying state.
  - `sudo /opt/achilles-staging/bin/deploy.sh --now` — overrides live media deferral and clears
    `media-wait-since`.
- **Transition rollout:** the commit that introduces this split changes `caddy`, `livekit`, and
  `seaweedfs` definitions in `compose.yaml` (digest pinning, `./edge` directory mount, and `web`
  split), so its first deploy performs a one-time transition recreate of those containers. Merge it
  during a quiet window, then run `sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh`
  (which validates `ACHILLES_MEDIA_WAIT_MINUTES`, checks `python3` and `jq`, and ensures `caddy-data`
  and `caddy-config` are owned by `10001:10001`).
- **Troubleshooting:**
  - *Docker Compose upgrades:* upgrading Docker Compose on the VM can change computed
    `com.docker.compose.config-hash` values across services; the next deploy defers while meetings
    are active and converges once quiet or on `--now`.
  - *`staging.env` edits:* editing environment values consumed by media services changes their target
    config hash and triggers media-wait deferral on the next deploy tick.
  - *Later app commits during deferral:* while a media-changing commit is deferred, subsequent
    commits on `main` also carry that target `compose.yaml` difference and wait on the same
    `media-wait-since` window anchored to `current-sha` until meetings clear, `--now` is run, or
    the timeout expires.
  - *Stale `./edge` bind mount after a failed pre-split rollback:* if `caddy` is left on an older
    single-file bind mount or stale inode where `/etc/caddy/Caddyfile` is unreadable, `stg_edge_reload`
    logs a stale bind mount warning without failing the deploy; recreate `caddy` manually when
    `sessions=0`.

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

`sudo /opt/achilles-staging/repo/deploy/staging/bin/smoke-s3-multipart.sh` probes multipart uploads
on the storage service `staging.env` names, in either S3 mode. It writes only under a fresh
`_smoke/multipart-…/` prefix and removes what it wrote, also when stopped. It prints one line per
step (no key, signature, URL or bucket name), ends with `multipart probe ok (<mode>)`, and says how
many of six parts sent at once were answered `429`. `part ETag form: DIFFERENT` means the service
writes part ETags in a form multipart uploads will not accept; the run then fails at its end. It
finds its uploads in the listing by key, since the service may write another upload id in every
answer (R2 does), and asks again for up to 30 s while an upload, or an abort, is not there yet. A
`list uploads: FAILED` or `listing after abort: FAILED` line does not stop the run, which fails at
its end. If it prints `clean-up FAILED`, delete the named object, or abort its upload, under that
prefix in the storage console. After `kill -9` or a power loss nothing is cleaned up: do the same
for all three objects under the prefix of the first line, and delete the script's directory in
`/tmp`.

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
The document socket at `/v1/crdt/{assetId}/ws` shares that origin list; its frame cap is
`ACHILLES_CRDT_MAX_FRAME_BYTES` (default 1048576, range 65536 to 16777216).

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
sudo /opt/achilles-staging/bin/clean-day.sh          # collect and judge yesterday (UTC) into /var/lib/achilles-staging/clean-day, count the clean days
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

If `ACHILLES_LIVEKIT_EGRESS_ENABLED=true` is set in `/etc/achilles-staging/staging.env`,
`rollback.sh` refuses to roll back to a commit whose `compose.yaml` predates Egress (`valkey`
missing). Disable Egress first (see "Optional Egress & Valkey") before rolling back to a
pre-Egress commit.

If `ACHILLES_MEDIA_SERVER=achilles` is set, `rollback.sh` and `deploy.sh` refuse a commit whose
`compose.yaml` has no `media` service. Run `sudo /opt/achilles-staging/bin/media-server.sh use livekit`
first (see "Our own media server").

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

Dumps are custom format, compressed with zstd at level 1 (`pg_dump -Fc --compress=zstd:1`, without the rows of `meeting_recording_log_keys`; dumps before W4-11 used gzip). The live `pg_restore`, the restore test and `restore.sh` all run the same `pgvector/pgvector:pg16` image, so they read both.
Dumps stay on the VM's own disk. The object copy below is the only copy of files and recordings off the VM.

### Object copy to a second bucket (W4-11)

Uploaded files and meeting recordings live in the staging bucket: the SeaweedFS volume in local mode, the external bucket in external mode. After the dump and its restore test, `backup.sh` copies that bucket's `blobs/` and `egress/` prefixes to a second S3-compatible bucket, when the destination is set in `staging.env`. The copy runs with the staging lock released, so a deploy never waits for it. `uploads/` (uploads still in progress) and `exports/` are not copied. Meeting recordings are the `egress/` objects, so the copy takes them with the files, and a recording above 5 GiB is copied in parts (see below). While the destination is unset, the copy is skipped and no recording is copied off the VM.

| `staging.env` key | Meaning |
| :--- | :--- |
| `ACHILLES_BACKUP_S3_ENDPOINT` | `https://` endpoint of any S3-compatible service, for example `https://<account-id>.r2.cloudflarestorage.com` |
| `ACHILLES_BACKUP_S3_BUCKET` | Destination bucket; it must already exist |
| `ACHILLES_BACKUP_S3_REGION` | SigV4 region (`auto` for R2) |
| `ACHILLES_BACKUP_S3_ACCESS_KEY_ID` | Key ID with access to the destination bucket only |
| `ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY` | Secret for that key. Never printed. |

The owner picks the destination; no value is set by default. With all five unset, or set to an empty value such as `ACHILLES_BACKUP_S3_BUCKET=""`, the copy is skipped and the backup runs exactly as before. Once any one has a value, all five are required: a partly set destination fails the copy and the backup service, and the message names the missing key. The source is read with the existing `ACHILLES_S3_*` values, through Caddy's CA in local mode. The credentials are read with tracing off, so `bash -x` does not print them.

What each daily run does:

- A key already in the destination with the same size is skipped. A new or changed object is downloaded to `/var/tmp` (`ACHILLES_BACKUP_TMPDIR` overrides it), uploaded with its content type and content disposition, and checked by size. An object above 5 GiB is uploaded in parts (a multipart upload), because one PUT holds at most 5 GiB; a failed part aborts that upload, fails the run, and the rest still copy.
- A deleted object, or the old version of a replaced object, is copied server side to `trash/<UTC date>/<key>` and then removed from the live copy. The old version is copied before the new one overwrites it. An object above 5 GiB is copied server side in parts the same way, because one CopyObject holds at most 5 GiB.
- A trash folder more than 15 days old is deleted. A deletion is filed by the next daily run, at most a day later, so a deleted object stays at least 15 days. That outlives the 14-day PostgreSQL dumps, which may still name it. R2 has no bucket versioning, so this trash folder is the only place the copy keeps a deleted object.
- A failed listing of either bucket changes nothing. An empty source prefix under a non-empty copy moves nothing to trash and fails the run; the escape hatch below is the way out. A failed object fails the run, the rest still copy, and the next run retries it.

The backup service fails when the copy fails, after the dump and its restore test have run. `last-object-backup` in the state directory holds `result=ok` or `result=fail`.

`ACHILLES_BACKUP_OBJECT_TIMEOUT` caps one copy run. It takes a number of seconds, or a number followed by `s`, `m`, `h` or `d` (`12h`, for example). Unset, the cap is `6h`. A run that reaches the cap stops, `last-object-backup` records `result=fail`, and the PostgreSQL backup stays ok. No object is left half-written, and the next daily run skips what already landed.

The first run is the long one. It copies every object the copy does not have yet, recordings included, in one go. Its duration depends on the size of the staging bucket and on the link between the VM and both buckets, and it can pass the cap. When it does, the next daily run continues from where the first stopped. To finish the first copy sooner, set a larger cap in `staging.env` for those days (for example `ACHILLES_BACKUP_OBJECT_TIMEOUT=24h`), then set it back or delete the line.

Two copies cannot overlap. A copy that starts while another one runs exits at once with `another object backup is running`, so an operator run during the timer's run does nothing.

An empty source prefix is sometimes intended: every recording was deleted at the source on purpose, for example. The run keeps failing until the copy has no objects under that prefix, because the copy still holds them. Check the source first, then run the copy once by hand and name the prefix:

```bash
sudo /opt/achilles-staging/bin/object-backup.sh --allow-empty-prefix egress
```

That run moves the copy's objects under the named prefix to `trash/<date>/`, where the 15-day rule applies to them. The next daily run finds nothing to move under that prefix, so it runs clean while the source stays empty. The flag takes `blobs` or `egress`, works for one run only, and cannot be combined with `--verify`. It does not bypass a failed listing, which still changes nothing.

To check the copy against the dumps:

```bash
sudo /opt/achilles-staging/bin/object-backup.sh --verify  # check the copy against the last 14 days of dumps
```

The check reads every daily dump from the last 14 days through `pg_restore` (the stack must be up), collects the blob and recording keys each dump names, and checks that each key exists in the destination, live or in trash. It skips `meeting_recordings` rows in `starting`, `recording`, `stopping`, `composing` or `failed`, because no finished object has to exist in those states; `processing`, `ready`, unknown states and dumps without a `status` column are checked. Objects under `recording-logs/` are never copied by `object-backup.sh` and never checked here. It prints counts only: `verify dumps=N keys=N missing=N`. It exits 1 when a key is missing or no dump is in the window. A dump made before the copy first ran can name an object that was deleted before the copy existed; that shows as missing until the dump is 14 days old.

## Restore

```bash
sudo /opt/achilles-staging/bin/restore.sh /var/backups/achilles-staging/<file>.dump
```

`restore.sh` first checks the dump with `pg_restore --list` inside the postgres container; if it is
not a readable dump, it aborts and the database and server are untouched. `--list` reads only the
dump's header and table of contents, so a truncated file can pass it — the real restore therefore
runs into a scratch database first. The script stops the server (and any running or restarting
recorder services), restores the dump into `achilles_restore` with `--exit-on-error`, and only when
that succeeds runs both renames in a single `psql -c` (one implicit transaction): `achilles` to
`achilles_prev_<time>` and `achilles_restore` to `achilles`, then starts the stopped services
again.

If a step before the swap fails or is interrupted, `achilles_restore` is dropped, the stopped
services start again, and the live `achilles` is untouched. A Ctrl-C while a service is stopping is
answered once the stop has ended. If the swap command exits non-zero, `restore.sh` does not trust
the exit code: it queries `pg_database` for `achilles`, `achilles_prev_<time>` and
`achilles_restore`. If `achilles` and `achilles_prev_<time>` exist and `achilles_restore` does not,
the swap committed and `restore.sh` proceeds and reports that the restored data is live. If
`achilles` and `achilles_restore` exist and `achilles_prev_<time>` does not, the swap did not
happen, `achilles_restore` is dropped, services start again, and `achilles` is untouched. In every
other case, and when `pg_database` cannot be read after retries, `restore.sh` drops nothing, starts
no service, and its last line names `achilles`, `achilles_prev_<time>` and `achilles_restore`.
After a crash of the machine the script prints nothing any more, so no line names the databases and
the services it stopped stay stopped: list the databases with the first block below.

The newest `achilles_prev_<time>` is kept, and pre-restore databases from earlier runs are dropped.
Restoring a pre-deploy dump after a rollback puts the schema back to what the older server expects.

To undo a restore, or to bring `achilles` back after an interrupted one, first stop the deploy timer
and everything that uses the database, then list the databases. Leave out the recorder lines, here
and at the end, when the recorder is not turned on.

```bash
sudo systemctl stop achilles-staging-deploy.timer
sudo docker stop achilles-staging-server-1
sudo docker stop achilles-staging-recorder-recorder-capture-1 achilles-staging-recorder-recorder-compose-1
sudo docker exec achilles-staging-postgres-1 psql -U achilles -d postgres -Atc \
  "SELECT datname FROM pg_database WHERE datname LIKE 'achilles%';"
```

Then run one of the next two blocks, with `<time>` taken from the list.

`achilles` is missing:

```bash
sudo docker exec achilles-staging-postgres-1 psql -v ON_ERROR_STOP=1 -U achilles -d postgres \
  -c "ALTER DATABASE achilles_prev_<time> RENAME TO achilles;"
```

Undo a restore (`achilles` is there). The first statement closes connections to `achilles` that
outlived the stop, as `restore.sh` does; it also ends a backup that is running, so run that backup
again later. Both renames run in one transaction, so either both happen or neither does:

```bash
sudo docker exec achilles-staging-postgres-1 psql -v ON_ERROR_STOP=1 -U achilles -d postgres \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'achilles' AND pid <> pg_backend_pid();" \
  -c "ALTER DATABASE achilles RENAME TO achilles_bad; ALTER DATABASE achilles_prev_<time> RENAME TO achilles;"
```

That fails with `database "achilles_bad" already exists`, and changes nothing, when `achilles_bad`
is left from an earlier undo. If you no longer need that copy, drop it and run the block above
again. If you do, use another name instead of `achilles_bad`.

```bash
sudo docker exec achilles-staging-postgres-1 psql -U achilles -d postgres -c "DROP DATABASE achilles_bad;"
```

When the database is in place, start what you stopped:

```bash
sudo docker start achilles-staging-server-1
sudo docker start achilles-staging-recorder-recorder-capture-1 achilles-staging-recorder-recorder-compose-1
sudo systemctl start achilles-staging-deploy.timer
```

## Network

Only Caddy and LiveKit publish ports, on `192.168.18.171`: Caddy 8443 and 8444, LiveKit TCP 7881 and
UDP 7882. PostgreSQL, SeaweedFS and the server have no published port. LiveKit's signalling port
7880 is not published either: Caddy proxies `/rtc` and `/rtc/*` to it. Its Twirp API and the
server's `/internal/*` routes are not on the app origin. Docker's published ports skip `ufw`, so
`achilles-staging-firewall.service` keeps a chain `ACHILLES-STAGING` and sends traffic to it from the
first three rules of `DOCKER-USER`, one per target:

| Target | Address | Ports |
| :--- | :--- | :--- |
| Caddy | `10.203.71.10` | TCP 8443, 8444 |
| LiveKit media over TCP, when UDP is blocked | `10.203.71.11` | TCP 7881 |
| LiveKit media over UDP | `10.203.71.11` | UDP 7882 |

The jumps match every interface, so traffic arriving on a future VPN or a second NIC is filtered too, and inside the
chain only established or related traffic, `192.168.18.0/24`, and the compose network's own subnet
`10.203.71.0/24` (containers reaching Caddy through the host, such as the server dialing the S3
public endpoint) are allowed; everything else is dropped. That subnet RETURN covers every target, so
any container on the compose network also reaches LiveKit's 7881 and 7882: "LAN only" limits
sources outside the host, not containers on that network. `firewall.sh` adds the new rules before it
deletes old ones, so `DOCKER-USER` always has a jump while it reconciles, and `install.sh` applies a
change with `systemctl reload-or-restart`. The unit has no `ExecStop`: stopping it, or
`systemctl restart docker` (the unit is `PartOf=docker.service`), leaves the rules in place, and the
unit applies them again before docker starts again. Docker keeps `DOCKER-USER` across its own restart.
`sudo /opt/achilles-staging/bin/firewall.sh --remove` takes the rules out by hand. After a reboot the
unit runs before `docker.service` and creates `DOCKER-USER` itself, so the chain is closed before
docker starts any container that publishes a port; docker keeps the existing chain and adds its
`FORWARD` jump to it. Print the rules without root with
`/opt/achilles-staging/bin/firewall.sh --print --cidr 192.168.18.0/24`. Ports 80
and 443 stay free for another project's staging, and SSH never matches the jump. Check the rules
with `sudo /opt/achilles-staging/bin/firewall.sh --check`.

A router that forwards a port may put its own LAN address on the packets, and they would then pass as
the office. Set `ACHILLES_LAN_ROUTER=192.168.18.1` in `staging.env` to drop everything from that one
address, open connections too, before the LAN is let in. Leave it out when people come in through a VPN on the router,
because they carry the same address. Apply a change with
`sudo systemctl reload-or-restart achilles-staging-firewall.service`. To take the rule out, remove the
line and run the same command.

### Address plan

The compose network `achilles-staging_achilles` is `10.203.71.0/24`. It is laid out the way a LAN
keeps static reservations outside its DHCP pool: one block for the addresses that something outside
Docker's DNS depends on, one dynamic pool for everything else, and the rest left free.

| Address or range | Holder | Fixed or dynamic, and why |
| :--- | :--- | :--- |
| `10.203.71.1` | Gateway (the host's bridge) | Fixed by `gateway` in `compose.yaml`. |
| `10.203.71.2` to `.31` (`.0/27`) | Static block | Never handed out by Docker: it lies outside `ip_range`. |
| `10.203.71.10` | Caddy | Static. `ACHILLES_TRUSTED_PROXIES` trusts `X-Forwarded-For` only from this address, and the firewall jumps match it as the destination after Docker's DNAT. |
| `10.203.71.11` | LiveKit, or our own media server in its place | Static. The firewall jumps for media ports 7881 and 7882 match it as the destination after Docker's DNAT. LiveKit advertises the host address (`rtc.node_ip`), and also this address when Egress is on (`rtc.advertise_internal_ip`, see Optional Egress & Valkey). |
| `10.203.71.64` to `.127` (`.64/26`) | Dynamic pool (`ip_range`) | PostgreSQL, SeaweedFS, `seaweedfs-init`, the server, optional Valkey and Egress (when enabled), and one-off `compose run` containers such as `migrate`. Containers reach each other by service name, so these addresses may change on every recreate. |
| `.32` to `.63`, `.128` to `.254` | Free | Room to grow the block or the pool. |

Only Caddy and the media server have a static address. Nothing else is reached by IP: the server dials
`postgres`, `seaweedfs` and `livekit` by service name, and Caddy proxies to `server` and `livekit` by
name. `deploy/staging/tests/deploy_test.sh` fails when a static address leaves the block, falls inside
the pool, or no longer matches `firewall.sh` or `ACHILLES_TRUSTED_PROXIES`.

This follows Docker's IPAM settings: `ip_range` is the "range of IPs from which to allocate container
IPs" ([Compose networks, `ipam`](https://docs.docker.com/reference/compose-file/networks/)), and an
`ipv4_address` needs a subnet that covers it, not the range
([`ipv4_address`](https://docs.docker.com/reference/compose-file/container-spec/)).

`sudo /opt/achilles-staging/bin/recreate-network.sh --check` compares the live network and every
running container with this plan, and checks that each service container answers to its service
name on the network. It prints one `ok` or `MISMATCH` line per item and exits 0 only when all of them
match.

Browsers send a cookie to every port of a host, so another project served from the same IP would
receive `achilles_session`. Give a second project its own host name before it shares this VM.

## LiveKit

LiveKit (`livekit/livekit-server`, pinned in `compose.yaml`) runs as uid `ACHILLES_LIVEKIT_UID`
(10003) at `10.203.71.11` and reads `/etc/achilles-staging/livekit.yaml` read-only. `install.sh`
renders that file from `staging.env`: the API key and secret, `rtc.node_ip` set to the staging host
address, media on TCP 7881 and UDP 7882, and the webhook `http://server:8080/internal/webhooks/livekit`.
When Egress is on, or when `ACHILLES_RECORDING_BACKEND=rust` or the recorder project has
containers, it also sets `rtc.advertise_internal_ip`, so LiveKit advertises its compose address as
well as the host address (see Optional Egress & Valkey and Optional recorder services).
Only the LiveKit server runs by default: no egress, ingress, TURN or Redis. At idle it uses about 15 to 35 MiB.
The server verifies LiveKit's signed webhook on `POST /internal/webhooks/livekit` using
`ACHILLES_LIVEKIT_API_KEY` and `ACHILLES_LIVEKIT_API_SECRET`, returning `204` once recorded (or `503`
with `Retry-After` if keys are not configured).

### Optional Egress & Valkey

LiveKit Egress (`livekit/egress`) and Valkey (`valkey/valkey`) are gated behind
`ACHILLES_LIVEKIT_EGRESS_ENABLED=true` in `/etc/achilles-staging/staging.env` (off by default when unset
or `false`). Neither service publishes any port. Always set the flag inside `/etc/achilles-staging/staging.env`,
never as a shell environment variable passed to `install.sh` (on a fresh host, run `install.sh` once
first to create `staging.env`, then set the flag in `staging.env` and re-run `install.sh`).

Turning Egress on also sets `rtc.advertise_internal_ip` in `livekit.yaml`, so LiveKit advertises
its compose address (`10.203.71.11`) as well as the host address. Without it, the egress container
cannot reach media through the host address alone because Docker does not DNAT bridge traffic to
that address, so ufw drops the packet and recordings end as EGRESS_ABORTED ("Start signal not
received").

- **Enable:**
  1. Set `ACHILLES_LIVEKIT_EGRESS_ENABLED=true` in `/etc/achilles-staging/staging.env`.
  2. Run `sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh`: appends any missing egress
     secrets to `staging.env` (`ACHILLES_VALKEY_PASSWORD`, `ACHILLES_VALKEY_UID`,
     `ACHILLES_EGRESS_S3_ACCESS_KEY_ID`, `ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY`, `ACHILLES_EGRESS_UID`),
     adds the scoped `achilles-staging-egress` identity (`Write:<bucket>/egress/*`) to
     `/etc/achilles-staging/seaweedfs-s3.json`, adds `redis` (`valkey:6379`) and
     `rtc.advertise_internal_ip` to `/etc/achilles-staging/livekit.yaml`, and renders `/etc/achilles-staging/valkey.conf` (mode `600`,
     owner `10004:10004`) and `/etc/achilles-staging/egress.yaml` (mode `600`, owner `1001:0`).
  3. Start `valkey` and `egress` (`sudo bash -c '. /opt/achilles-staging/bin/lib.sh && stg_lock && stg_up -d --wait'`,
     or wait for the next deploy; `stg_lock` keeps the manual start from racing the
     `achilles-staging-deploy.timer`, matching `deploy.sh`), confirm `sessions=0` with
     `sudo /opt/achilles-staging/bin/deploy.sh --media-status`, and restart both `achilles-staging-livekit-1` and
     `achilles-staging-seaweedfs-1` (`sudo docker restart achilles-staging-livekit-1 achilles-staging-seaweedfs-1`)
     so they reload the updated bind-mounted `livekit.yaml` and `seaweedfs-s3.json`.
     In external S3 mode there is no `seaweedfs-s3.json` identity and no SeaweedFS container
     to restart: `install.sh` renders `egress.yaml` with the external endpoint and the app
     key pair instead (see "External S3 (Cloudflare R2)"), and step 3 is
     `deploy.sh --reconcile`, which recreates Egress so it reloads the file.
  When enabled, `stg_compose` passes `--profile egress` to `docker compose`, starting `valkey` (uid
  `ACHILLES_VALKEY_UID` default `10004`, read-only root filesystem, `maxmemory 128mb`, `noeviction`)
  and `egress` (uid `ACHILLES_EGRESS_UID` default `1001:0`, `SIGINT` with a 90 s stop grace period).
- **Disable:**
  1. Set `ACHILLES_LIVEKIT_EGRESS_ENABLED=false` in `/etc/achilles-staging/staging.env`.
  2. Run `sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh`: removes any stale
     `/etc/achilles-staging/valkey.conf` and `/etc/achilles-staging/egress.yaml`, and re-renders
     `livekit.yaml` without `redis` and `rtc.advertise_internal_ip`, and `seaweedfs-s3.json` without `achilles-staging-egress`.
  3. Confirm `sessions=0` with `sudo /opt/achilles-staging/bin/deploy.sh --media-status`, then restart
     `achilles-staging-livekit-1` and, in local S3 mode only, `achilles-staging-seaweedfs-1`
     (`sudo docker restart achilles-staging-livekit-1 achilles-staging-seaweedfs-1`; in
     external S3 mode SeaweedFS is not running, and `deploy.sh --reconcile` takes its place).
  4. Remove the `egress` and `valkey` containers
     (`sudo bash -c '. /opt/achilles-staging/bin/lib.sh && stg_compose_all_profiles rm -sf egress valkey'`,
     or let the next deploy's `stg_up` remove them; `recreate-network.sh` also tears them down via
     `stg_compose_all_profiles down --remove-orphans`).
- **Measured** on 14 December 2026 on this machine (4 CPU, 8 GB) with `deploy/measure-recording.sh`:
  a 60 minute 720p recording, four cameras and a 1080p shared screen, a second meeting in the last
  20 minutes, the load sent from another machine. No audio gap of 100 ms or more, 0.36% of frames
  dropped (limit 2%), API p99 14.9 ms, no swap and no OOM kill. The machine used 65% of its CPU on
  average and 83% at most, the recorder about two CPUs. One recording at a time fits, so the machine
  stays at 4 CPU.
- **Measured** on 15 December 2026, a 10 minute run of the same load: p95 jitter at most 10 ms for
  audio in both directions and for incoming video, at most 30 ms for outgoing video (LiveKit's own
  histograms, read through a `prometheus_port` turned on for the run only). `backup.sh` ran during
  the recording, took 9 s, exited 0 and left no audio gap. A staging deploy during the same
  recording recreated the server and Caddy and left an 8.6 s audio gap and 2.22% dropped frames in
  the file; splitting edge `caddy` from `web` and deferring media-service restarts (see
  "Live-media deploys and edge reloads") prevents that gap on routine app deploys.
- **Rollback guard:** `rollback.sh` refuses to roll back to a commit prior to Egress support while
  `ACHILLES_LIVEKIT_EGRESS_ENABLED=true`. Disable Egress with the steps above first, then run
  `rollback.sh`.

The flag also reaches the server: `compose.yaml` passes `ACHILLES_LIVEKIT_EGRESS_ENABLED` (default
`false` when unset) to the `server` service, so the server refuses to start when it is `true` without
a complete media plane and S3. Turning it off stops new recordings from starting, removes the
`meetings.recording` capability and switches off the sweep that stops stray Egress jobs, so stray
Egress jobs are not stopped while it is off. The reconcile loop still tracks active recordings
(`starting`, `recording`, `stopping`) when an egress plane is configured. With
`ACHILLES_MEDIA_PLANE=noop` (tests and development only) the flag may be `true` without LiveKit.
Recordings that already exist stay listable, playable, downloadable and deletable.

`ACHILLES_RECORDING_ORG_QUOTA_BYTES` in `staging.env` sets the per-organization recording quota
(range 1 to 10995116277760 bytes, default 53687091200). Empty means the default. Recordings in
`processing` and `ready` count toward the quota.

`ACHILLES_RECORDING_LOG_KEY` is the master key for raw recording logs: the standard base64, with
padding, of exactly 32 random bytes. The server reads it from its environment. Unset, empty or only
white space, the server starts as usual, unless `ACHILLES_RECORDING_BACKEND` is `rust`. A value with
white space around a key, or any value that is not the base64 of exactly 32 bytes, stops the start,
and the message names the variable and never the value. `compose.yaml` passes
`ACHILLES_RECORDING_BACKEND` and `ACHILLES_RECORDING_LOG_KEY` to `server` (empty when unset);
`recorder.compose.yaml` passes `ACHILLES_RECORDING_LOG_KEY` to `recorder-capture` and
`recorder-compose`. The key is a secret: never put it on a command line, in the database or in a
backup. The daily dump and the dump before a deploy leave out the rows of
`meeting_recording_log_keys`, so a deleted key does not come back from a dump.

### Optional recorder services

The Rust recorder (`recorder-capture` and `recorder-compose`) runs in its own Compose project
(`achilles-staging-recorder`, [recorder.compose.yaml](../deploy/staging/recorder.compose.yaml))
joined to the app network as `external: true`. Routine app deploys, rollbacks and reconciles never
touch, wait for or fail because of those containers. Manage them only with
`sudo /opt/achilles-staging/bin/recorder.sh up|down|status [--force]`, which shares the deploy lock.

Requirements before turning it on: the server release that reads `ACHILLES_RECORDING_BACKEND`
(an older server ignores `rust` and keeps using Egress), migrations
`20270211090000_meeting_recording_composing` and `20270211100000_meeting_recording_consents`, and
the `pg_dump` exclusion for `public.meeting_recording_log_keys`.

| `staging.env` key | Default | Meaning |
| :--- | :--- | :--- |
| `ACHILLES_RECORDER_IMAGE` | required by `recorder.sh` | Local image reference (`pull_policy: never`). |
| `ACHILLES_RECORDING_BACKEND` | `egress` | Passed to `server`: `egress` (or empty) or `rust`. |
| `ACHILLES_RECORDING_LOG_KEY` | unset | Canonical padded base64 of 32 random bytes; checked before deploys, rollbacks, restores and `recorder.sh up`. |
| `ACHILLES_RECORDER_UID` | `10005` | Non-zero uid and gid for both containers. |
| `ACHILLES_RECORDER_CAPTURE_CPUS` / `_MEM_LIMIT` | `1.0` / `384m` | Limits for `recorder-capture` (no swap). |
| `ACHILLES_RECORDER_COMPOSE_CPUS` / `_MEM_LIMIT` | `3.0` / `1536m` | Limits for `recorder-compose` (`cpu_shares: 256`, no swap, `/tmp` scratch volume). |

- **Image build:** `docker build -f recorder/Dockerfile -t achilles-recorder:local .` (WebM default).
  `--build-arg RECORDER_FORM=mp4` builds the MP4 form, on the machine that runs it. Both
  containers set `ACHILLES_DB_MAX_CONNECTIONS: "4"`.
- **Turning on:**
  1. Ensure the deployed staging release already includes the recorder support itself
     (`deploy/staging/bin/recorder.sh` and `deploy/staging/recorder.compose.yaml`), the server
     support for `ACHILLES_RECORDING_BACKEND` (an older server ignores `rust`), migrations
     `20270211090000_meeting_recording_composing` and `20270211100000_meeting_recording_consents`,
     and the `pg_dump` exclusion for `public.meeting_recording_log_keys`. On the first deploy of
     that release, the `server` container is recreated once because it receives the two new empty
     environment variables (`ACHILLES_RECORDING_BACKEND` and `ACHILLES_RECORDING_LOG_KEY`).
  2. Add `ACHILLES_RECORDING_LOG_KEY` (generated with `openssl rand -base64 32`) to
     `/etc/achilles-staging/staging.env` (or add an empty `ACHILLES_RECORDING_LOG_KEY=` line for
     `install.sh` to fill in).
  3. Load the image with `sudo docker load -i achilles-recorder.tar` and set
     `ACHILLES_RECORDER_IMAGE` in `/etc/achilles-staging/staging.env`.
  4. Run `sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh` so the updated scripts
     (including `recorder.sh`) are installed to `/opt/achilles-staging/bin` and any empty
     `ACHILLES_RECORDING_LOG_KEY=` line is filled in.
  5. Run `sudo /opt/achilles-staging/bin/recorder.sh up`. It checks the key, image, limits, UID,
     network, PostgreSQL and `meeting_recording_consents`, starts both containers, waits 5 s to
     confirm neither restarted, and prints the image ID. It warns when `livekit.yaml` does not
     advertise the internal address yet, which step 6 changes.
  6. If Egress is off, run `sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh` again
     (now that the recorder containers exist, it adds `rtc.advertise_internal_ip: true` to
     `livekit.yaml`), confirm `sessions=0` with
     `sudo /opt/achilles-staging/bin/deploy.sh --media-status`, and run
     `sudo docker restart achilles-staging-livekit-1`.
  7. While no recording is being made, set `ACHILLES_RECORDING_BACKEND=rust` in
     `/etc/achilles-staging/staging.env` and run
     `sudo /opt/achilles-staging/bin/deploy.sh --reconcile`.
  8. Run one short test recording (start, stop, wait until ready, play and delete it) to confirm
     capture, compose and storage end to end.
- **Turning off:** set `ACHILLES_RECORDING_BACKEND=egress` and run
  `sudo /opt/achilles-staging/bin/deploy.sh --reconcile`. Wait until
  `SELECT count(*) FROM meeting_recordings WHERE recorder_backend = 'rust' AND status NOT IN ('ready', 'failed');`
  returns `0` (`sudo /opt/achilles-staging/bin/recorder.sh status` prints it; unlike
  `stg_rust_recordings_count active`, this also covers `composing` and `processing`). Then run
  `sudo /opt/achilles-staging/bin/recorder.sh down`, which removes the containers and the scratch
  volume.
- **New image:** load it with `sudo docker load -i achilles-recorder.tar`, wait while no meeting is
  being recorded and nobody starts one (count `0`, or pass `--force`), and run
  `sudo /opt/achilles-staging/bin/recorder.sh up`.
- **Stopping during a recording:** stopping `recorder-capture` leaves the recording open until a
  new process takes over after its lease, leaving a gap (up to ~20 s plus start time); after a hard
  kill, data not yet uploaded is lost too. Stopping `recorder-compose` loses no data; the next
  process repeats the compose job. `up` and `down` refuse while any `rust` recording is unfinished
  (or the count is `unknown`) unless `--force` is given.
- **Interactions:** `stg_live_media_sessions` counts active `rust` recordings when
  `ACHILLES_RECORDING_BACKEND=rust` or the recorder project is running, before checking LiveKit
  health, so LiveKit changes defer. `restore.sh` stops running or restarting recorder services with
  `server` and restarts only what it stopped (on failure or signal too). `recreate-network.sh`
  refuses while the recorder project has containers (under the deploy lock) until `recorder.sh down`
  is run. `recorder.sh status` prints `services=unknown` and exits `1` if `ps` fails, and prints
  `configured_image=` rather than `image=` when no container exists.
- **Lost or changed key:** unfinished recordings cannot be decrypted and fail after the 72-hour
  compose deadline, when their raw logs are purged. Change the key only when
  `meeting_recording_log_keys` is empty.

`ACHILLES_BLOB_MAX_SIZE_BYTES` in `staging.env` sets the largest single-upload blob the server
accepts (range 1 to 104857600 bytes, default 26214400). Empty means the default; `compose.yaml`
passes the value through, so staging can set 50 MiB (52428800) there. Drive sends a new file over
16 MiB (or over this limit, when that is lower) in parts, on a server that offers uploads in parts;
the limit for those is `ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES` (default 1 GiB, see
`docs/ARCHITECTURE.md`). This setting still bounds every other upload, such as a Chat attachment
or a new version of a Drive file, and every Drive upload on a server without uploads in parts.

`ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES` sets the largest file uploaded in parts (range 16777216 to
4294967296 bytes, default 1073741824). `ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS` sets how long a
presigned link that plays a Drive or shared video or audio file lives (range 30 to 900 seconds).
Empty means the default for the first, and the time of `ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS` for the
second. `compose.yaml` passes both through.

Download headers on the S3 origin (`:8444`): SeaweedFS 3.97 ignores the signed
`response-content-disposition` and `response-content-type` query values, so Caddy (the `:8444`
site in `edge/Caddyfile`) sets the answer's `Content-Disposition` and `Content-Type` from those
values for GET and HEAD requests, each header on its own and only when its value appears once
and is valid (the disposition shape the server signs; a content type in the preview allowlist),
and only when SeaweedFS answers 200 or 206. A repeated query parameter rejects that header, and
each header otherwise keeps SeaweedFS's own value. Caddy also sets `Cache-Control: private,
no-store` on 200 and 206 GET and HEAD answers (`OPTIONS` preflight caching is untouched) and adds
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` to every answer from the
site. The request reaches SeaweedFS unchanged, so presigned URLs still verify. Any other answer
(403, 404, 412, 416 and the like) gets no `Cache-Control` from Caddy and keeps the
`Content-Disposition` and `Content-Type` that SeaweedFS sent, even when the request carries a valid
rewrite value.

Check it end to end with:

```bash
sudo /opt/achilles-staging/bin/smoke-livekit.sh
```

The script and the firewall unit without `ExecStop` reach the VM only when `install.sh` runs again
from `repo/` (see "Changing the stack"); `compose.yaml` and `edge/Caddyfile` arrive with the deploy.
If `livekit.yaml` is missing, the LiveKit container does not start and the deploy fails at `up`;
run `install.sh` to render it.

It pulls the pinned LiveKit CLI image (`livekit/livekit-cli`) and runs it on the host network. One
publisher and one subscriber join a new room through `wss://192.168.18.171:8443/rtc`, trusting
Caddy's CA, and exchange video for 10 seconds. The script passes when the subscriber received the
publisher's track with at least one packet, and LiveKit's log shows both clients on an advertised
address (`192.168.18.171:7881` or `:7882`, or `10.203.71.11` on those ports when Egress is on,
with both addresses offered to each client. The run then does not show that media flows over the host
address). The key and secret reach the CLI through a root-only env
file, never a command line. The clients run on the VM itself, so the smoke does not cross the
`ACHILLES-STAGING` chain; `firewall.sh --check` covers the rules. LiveKit closes the room on its own
about 20 seconds after the clients leave.

To change a LiveKit setting, change `install.sh` and run it again (see below); `compose.yaml` only
mounts the file. Confirm `sessions=0` via `deploy.sh --media-status`; a changed `livekit.yaml`
takes effect after `sudo docker restart achilles-staging-livekit-1`.

## Our own media server

Staging can run our own media server, `achilles-media`, instead of LiveKit. One of the two runs at a
time. Both use the address `10.203.71.11`, the name `livekit` on the compose network and the ports TCP
7881 and UDP 7882, so Caddy, the server, the recorder, the firewall and the web app work with either.

| `staging.env` key | Default | Meaning |
| :--- | :--- | :--- |
| `ACHILLES_MEDIA_SERVER` | `livekit` | `livekit` (or empty) or `achilles`. Written by `media-server.sh`; do not edit it by hand. |
| `ACHILLES_MEDIA_IMAGE` | needed for `achilles` | Local image reference. The image is built elsewhere and loaded by hand, never pulled. |

`lib.sh` turns the setting into a compose profile: `livekit` starts the service `livekit`, `achilles`
starts the service `media`. `install.sh`, `deploy.sh`, `rollback.sh`, `restore.sh`,
`recreate-network.sh` and `media-server.sh use` refuse any other value before they change anything.
Our server uses the key and secret LiveKit uses
(`ACHILLES_LIVEKIT_API_KEY`, `ACHILLES_LIVEKIT_API_SECRET`), and the server container is not
recreated by a switch.

**Install the scripts right after this change is merged**, with
`sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh` from a checkout that has it. A deploy
with the older scripts leaves the running LiveKit container as it is, but it takes LiveKit for a
service that goes away: it waits for running meetings at every deploy, it does not apply a change to
LiveKit in `compose.yaml`, and it does not start LiveKit where no container exists.

### Switch to our own server

1. Egress must be off, because it records only on LiveKit: `ACHILLES_LIVEKIT_EGRESS_ENABLED` is empty
   or `false` (see "Optional Egress & Valkey"). The Rust recorder works with both servers.
2. Load the image with `sudo docker load -i achilles-media.tar` and set `ACHILLES_MEDIA_IMAGE` in
   `/etc/achilles-staging/staging.env`. The image needs the directory `/var/lib/achilles-media`, owned
   by `10001:10001` with mode 700 (see "What our server keeps").
3. Choose a time without meetings and run:

   ```bash
   sudo /opt/achilles-staging/bin/media-server.sh use achilles
   ```

   It takes the deploy lock and refuses while people are in a meeting or a recording runs, or when it
   cannot tell. It stops LiveKit, starts our server, waits up to 60 s until it is healthy, and only
   then writes `ACHILLES_MEDIA_SERVER=achilles`. If our server does not get healthy, or you press
   Ctrl-C, it starts LiveKit again and `staging.env` stays as it was. The last line says which server
   runs.
4. Hold a short test meeting with two people. `smoke-livekit.sh` reads LiveKit's log and works only
   with LiveKit.

### Switch back to LiveKit

```bash
sudo /opt/achilles-staging/bin/media-server.sh use livekit
```

It follows the same steps the other way round. Egress can be turned on again after it.

### Look which one runs

`sudo /opt/achilles-staging/bin/media-server.sh status` prints the setting, the state of both servers
and the number of live media sessions, and ends with a sentence on which one runs. It changes nothing
and does not wait for the deploy lock. It exits 1 when something could not be read or the setting is
invalid.

- **The switch refuses because it cannot tell whether a meeting runs.** Try again after a moment. If
  the server itself is broken, stop it by hand, which ends every meeting on it, and run the switch
  again: `sudo docker stop achilles-staging-media-1` or `sudo docker stop achilles-staging-livekit-1`.
- **The machine went down, or the script was killed with `kill -9`, during a switch.** `staging.env`
  still names the old server. Run `media-server.sh use` with the server you want.

### What people in a meeting notice

A switch only starts while no meeting runs, so it cuts nobody off. Until the new server is healthy, a
few seconds and a minute at most, nobody can join a meeting. When the new server fails, the time until
LiveKit is back is added to that.

A restart of our server ends every room, because rooms are only in memory. The clients connect again
by themselves, after a break whose length was not measured. So a deploy that would restart our server
waits for running meetings, as it does for LiveKit (see "Live-media deploys and edge reloads").

### What our server keeps

The volume `media-state` is mounted at `/var/lib/achilles-media`, the directory named by
`ACHILLES_MEDIA_STATE_DIR`. A server that knows this variable writes there, in `decisions.json`, who was
removed, which rooms were deleted and whose rights changed, and reads it when it starts. An image whose
server does not know the variable leaves the directory empty and keeps these decisions in memory.

Docker gives a new, empty volume the owner and mode of the directory in the image. A volume made with
an image that has no such directory belongs to root, and it can keep that owner with a later image.
Nothing in the scripts looks at it, so check after the first switch and after a new image:

```bash
sudo docker exec achilles-staging-media-1 sh -c 'test -w "$ACHILLES_MEDIA_STATE_DIR" && echo writable'
```

If it prints nothing, give the volume to the user of the container. That keeps what is in it:

```bash
sudo docker run --rm --user 0 --network none --entrypoint sh -v achilles-staging_media-state:/state \
  "$(sudo docker inspect -f '{{.Config.Image}}' achilles-staging-media-1)" \
  -c 'ls -lan /state && chown -R 10001:10001 /state && chmod 700 /state'
```

Then restart the server while no meeting runs: `sudo docker restart achilles-staging-media-1`. Do not
remove the volume: the server would let people back in who were removed.

The volume is not part of a backup, and restoring the database does not change it, so decisions made
after that backup stay. A rollback to a release whose `compose.yaml` does not mount it leaves the volume
alone. The server then keeps new decisions in memory, and the next release that mounts the volume finds
the older ones again. The volume exists only on this host.

The server's metrics are reachable only inside its container, if the image has them:
`sudo docker exec achilles-staging-media-1 curl -fsS http://127.0.0.1:9464/metrics`.

### What does not work on our server

- Recording through LiveKit Egress. The server answers `501` to every Egress call. `install.sh`,
  `deploy.sh`, `rollback.sh`, `restore.sh`, `recreate-network.sh` and the switch refuse `achilles`
  together with `ACHILLES_LIVEKIT_EGRESS_ENABLED=true`.
- Events for the server that still wait when our server stops are lost after 5 s.
- Rooms with 25 people and rooms that last for hours were not measured. The limits, 1 GiB of memory
  and two CPUs, are far above what small rooms used.

### A new image of our server

Load it, set `ACHILLES_MEDIA_IMAGE` if the name changed, and run
`sudo /opt/achilles-staging/bin/deploy.sh --reconcile`. It exits 75 without a change while a meeting
runs. The next deploy would also recreate the container, and waits for running meetings too.

## External S3 (Cloudflare R2)

Staging can store files on an external S3 service instead of the SeaweedFS container. The
switch is one `staging.env` value: when `ACHILLES_S3_ENDPOINT` is set there to anything other
than `http://seaweedfs:8333`, the stack is in external mode; unset or empty is local mode,
exactly as before. In external mode `lib.sh` leaves the `seaweedfs` compose profile off, so
`seaweedfs` and `seaweedfs-init` do not run, the server does not wait on them (`depends_on`
with `required: false`; that needs Docker Compose 2.24 or newer, the VM runs 2.40.3), an
`stg_up` removes containers a previous local-mode stack left behind, and Egress writes
recordings to the same external bucket under `egress/`. The server and Egress use
`ACHILLES_S3_ENDPOINT`, `ACHILLES_S3_BUCKET` and `ACHILLES_S3_REGION` from `staging.env`;
the web app needs no change, because it already PUTs and GETs the presigned URLs the server
returns (`uploadFile` and `fetchDownload` in `apps/web/src/api/clients/blobs.ts` use the
returned URL verbatim and name no endpoint). The `:8444` Caddy site stays in `edge/Caddyfile`
for local mode; in external mode it has no upstream to resolve and nothing uses it.

| Value | Setting |
| :--- | :--- |
| `ACHILLES_S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` (the account's own R2 endpoint; the scripts take it from `R2_S3_ENDPOINT` and have no default) |
| `ACHILLES_S3_PUBLIC_ENDPOINT` | Same endpoint by default (`R2_S3_PUBLIC_ENDPOINT` overrides it) |
| `ACHILLES_S3_BUCKET` | `achilles` (`R2_S3_BUCKET` overrides it) |
| `ACHILLES_S3_REGION` | `auto` (`R2_S3_REGION` overrides it) |

The R2 key pair can read and write objects but cannot read or set bucket CORS, so the owner
sets the CORS policy on the `achilles` bucket in the Cloudflare dashboard (R2 → bucket →
Settings → CORS policy), exactly:

```json
[{"AllowedOrigins":["https://192.168.18.171:8443"],"AllowedMethods":["GET","PUT","HEAD"],"AllowedHeaders":["content-type","content-disposition","range","x-amz-checksum-sha256"],"ExposeHeaders":["ETag","Accept-Ranges","Content-Range","Content-Length"],"MaxAgeSeconds":3600}]
```

That list is the one `deploy/local/init-s3.sh` sets on the local SeaweedFS bucket, so both
modes answer the app's upload preflight the same way.

R2 is path-style compatible and honours the signed `response-content-*` overrides on presigned
GETs, so the download name and type come from the signed URL itself (`smoke-s3.sh` proves the
name). The Caddy `:8444` rewrite is a SeaweedFS-only workaround and plays no part in external
mode. The differences between the two are:

- SeaweedFS 3.97 ignores the signed `response-content-disposition` and `response-content-type`
  overrides (`deploy/local/tests/s3_content_disposition_check.sh` checks that), so a self-hosted
  SeaweedFS deployment must be reached through Caddy's `:8444` site, which applies them at the
  edge as described above. A bare SeaweedFS endpoint gets none of it. The local
  `docker-compose.yml` publishes SeaweedFS directly on port 8333 with no Caddy in front, so local
  downloads keep SeaweedFS's stored disposition and type, carry no `Cache-Control: private,
  no-store`, and have no `nosniff` or `Referrer-Policy` headers. That is a local-development
  caveat only; staging local mode always goes through `:8444`.
- Every presigned download URL signs `response-cache-control=private, no-store`. R2 applies it
  natively; SeaweedFS ignores it, so behind `:8444` Caddy sets `Cache-Control: private, no-store`
  on 200 and 206 answers instead.
- The staging R2 hostname (`*.r2.cloudflarestorage.com`) cannot carry custom response headers,
  so downloads served straight from it have no `X-Content-Type-Options: nosniff` and no
  `Referrer-Policy: no-referrer`. Caddy cannot add them there, because in external mode nothing
  fronts the R2 endpoint (`:8444` stays for local mode and has no upstream).
- A production deployment on R2 therefore needs a custom domain in front of the bucket, not the
  `*.r2.cloudflarestorage.com` hostname, with Cloudflare Transform Rules on that domain adding
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` to responses. Until then a
  production R2 download differs from a SeaweedFS-behind-Caddy download by those two headers.
  (The app origins already send `Referrer-Policy`: `:8443`
  in `edge/Caddyfile` and the web container's `web.Caddyfile`.)

### Switch steps

Run these on the VM as root. Nothing here prints a key. The order matters: objects
uploaded between a bulk copy and the switch would otherwise be lost, so the app is
stopped for a final catch-up copy before `staging.env` changes, and the switch is then
applied explicitly, because the deploy timer at the already-deployed commit is a no-op
(`deploy.sh` exits at "already at" when current and target match).

1. Stop the deploy timer and confirm nothing is live; if `sessions` is not 0, stop here
   and wait for a quiet window:

   ```bash
   sudo systemctl stop achilles-staging-deploy.timer
   sudo /opt/achilles-staging/bin/deploy.sh --media-status
   ```

2. Make sure the R2 keys file exists, root-only, with two lines, `R2_ACCESS_KEY_ID=...` and
   `R2_SECRET_ACCESS_KEY=...` (mode 600). `use-external-s3.sh` and `migrate-s3.sh` refuse a
   group- or world-readable keys file. Set the bucket CORS above in the Cloudflare
   dashboard. The endpoint has no default in any script; pass the account's endpoint as
   `R2_S3_ENDPOINT` on each command below (`R2_S3_PUBLIC_ENDPOINT`, `R2_S3_BUCKET` and
   `R2_S3_REGION` override the public endpoint, bucket and region when they differ).
3. Bulk-copy the objects off SeaweedFS while the app is still up (this catches almost
   everything; step 5 catches the rest):

   ```bash
   sudo env R2_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com \
     /opt/achilles-staging/repo/deploy/staging/bin/migrate-s3.sh /root/r2.keys
   ```

   `migrate-s3.sh` runs on the host with `python3 -I`, reads the source bucket
   (`achilles-staging`) through Caddy's `:8444` site, and writes every object to the external
   bucket under the same key, content type and content disposition, spooling each copy
   under `/var/tmp` after a free-space check. It first proves the destination keys with one
   signed list (401/403 or any other non-200 there aborts before anything is downloaded),
   treats only a 404 destination HEAD as missing, and gives every connection a 30 s socket
   timeout. It prints counts only, plus the failing phase and HTTP status on errors (never a
   key or object contents), and exits non-zero on any failure. An object already present at
   the destination with the same size is skipped, so re-running it only copies what is
   missing. It refuses to run once `staging.env` already points at the external endpoint,
   because the local keys are gone by then.
4. Stop the server (and Egress, when it is on), so nothing writes during the catch-up, then
   run the same `migrate-s3.sh` command again; it copies only what arrived since the bulk
   pass:

   ```bash
   sudo bash -c '. /opt/achilles-staging/repo/deploy/staging/bin/lib.sh && stg_lock && stg_compose stop server'
   sudo bash -c '. /opt/achilles-staging/repo/deploy/staging/bin/lib.sh && stg_lock && stg_compose stop egress'
   sudo env R2_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com \
     /opt/achilles-staging/repo/deploy/staging/bin/migrate-s3.sh /root/r2.keys
   ```

   The `egress` stop line is only for hosts with `ACHILLES_LIVEKIT_EGRESS_ENABLED=true`.
5. Switch `staging.env`. The helper takes the staging lock and writes the env file in one
   atomic pass; the first switch keeps the pre-switch copy at
   `/etc/achilles-staging/staging.env.pre-external` (mode 600, never overwritten), and
   Egress keys, when present or Egress is on, are pointed at the same pair:

   ```bash
   sudo env R2_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com \
     /opt/achilles-staging/repo/deploy/staging/bin/use-external-s3.sh /root/r2.keys
   ```
6. Re-run the installer from the deployed checkout. In external mode it validates the key
   pair, bucket, region and public endpoint before touching anything (refusing with the
   missing name only), does not generate S3 or Egress S3 keys (Egress defaults to the app
   key pair) and does not render `seaweedfs-s3.json` or ensure the `seaweedfs-data` volume;
   when Egress is on it renders `egress.yaml` with the external endpoint, bucket and region.
   Installing also puts `use-external-s3.sh`, `migrate-s3.sh` and the updated `smoke-s3.sh`
   into `bin/`:

   ```bash
   sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh
   ```
7. Apply the switch explicitly, then verify by eye that the running server holds the
   external endpoint (one env key only, never the full environment):

   ```bash
   sudo /opt/achilles-staging/bin/deploy.sh --reconcile
   sudo docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' achilles-staging-server-1 | grep '^ACHILLES_S3_ENDPOINT='
   ```

   `deploy.sh --reconcile` runs `stg_up` for the running release (starting or removing
   SeaweedFS with the new mode), force-recreates Egress when it is on (a change rendered
   only into `egress.yaml` does not alter the compose hash), reloads Caddy, probes
   `/ready`, and fails unless the server container holds the expected
   `ACHILLES_S3_ENDPOINT`. For Egress the container env proves nothing, because the binary
   reads only `egress.yaml`; reconcile instead compares `.s3.endpoint` and `.s3.access_key`
   in `/etc/achilles-staging/egress.yaml` against `staging.env` (printing neither) and
   fails, telling you to run `install.sh`, when they differ. Over live media sessions it
   applies nothing, says so, and exits 75 (live session, nothing applied); re-run it at
   `sessions=0`. Starting the deploy service alone would not apply any of this
   at the deployed commit.
8. Start the timer again and smoke the external path:

   ```bash
   sudo systemctl start achilles-staging-deploy.timer
   sudo /opt/achilles-staging/bin/smoke-s3.sh
   ```

   `smoke-s3.sh` signs PUT, GET and DELETE against the configured endpoint and checks a
   CORS preflight (`OPTIONS`, app origin, `PUT` with the headers the app sends) and a
   presigned GET's `Content-Disposition`. A preflight failure reads
   `CORS not set on the bucket`, which means the dashboard CORS (step 2) is missing or
   wrong. Database backups are unchanged, and R2 objects sit outside the VM backup, as the
   SeaweedFS volume did.

### Rotate the R2 keys

Egress reads its keys from the rendered `egress.yaml`, not from `staging.env`, so rotating
the key pair needs the same apply as a switch; changing `staging.env` alone leaves Egress
on the old keys. In a quiet window (`sessions=0`, timer stopped as in step 1):

1. Replace the values in the root-only keys file.
2. Re-run `use-external-s3.sh` (already external, so no new `staging.env.pre-external`
   copy is taken) and `install.sh`, which re-renders `egress.yaml` with the new keys.
3. Run `deploy.sh --reconcile`: it recreates the server with the new env keys and
   force-recreates Egress so it reloads `egress.yaml`, and it verifies `egress.yaml`
   carries the rotated access key (failing with "run install.sh" when it does not).
   Finish with the timer started and `smoke-s3.sh`, whose signed PUT proves the new keys.

### Go back to SeaweedFS

Do this in a quiet window, in the same shape as the switch:

1. Stop the deploy timer, confirm `sessions=0`, and stop the server (and Egress, when on)
   with the commands in Switch step 4, so nothing writes to R2 while the env flips back.
2. Restore the pre-switch env over `staging.env` and keep it mode 600. That brings back
   the local keys, bucket `achilles-staging` and region, and drops the external endpoint.
   `staging.env.pre-external` is the state from the first switch, so any `staging.env`
   change made since then (rotated LiveKit keys, a new `ACHILLES_WEB_ORIGIN`, and so on)
   is lost by the restore and must be carried over by hand into the restored file. This
   names-only diff (values blanked out) shows which names differ or exist on one side only:

   ```bash
   sudo bash -c "diff <(sed 's/=.*/=/' /etc/achilles-staging/staging.env.pre-external) <(sed 's/=.*/=/' /etc/achilles-staging/staging.env)"
   sudo cp /etc/achilles-staging/staging.env.pre-external /etc/achilles-staging/staging.env
   sudo chmod 600 /etc/achilles-staging/staging.env
   ```
3. Run `install.sh` again: local mode renders `seaweedfs-s3.json` (and the scoped Egress
   identity, when Egress is on) and ensures the `seaweedfs-data` volume again.
4. Apply explicitly (a timer start at the deployed commit would do nothing; exit 75 from
   `--reconcile` means a live session deferred it and nothing was applied, so re-run at
   `sessions=0`) and verify
   the running server now holds `http://seaweedfs:8333` (reconcile also checks
   `egress.yaml` against `staging.env` when Egress is on, as in Switch step 7):

   ```bash
   sudo /opt/achilles-staging/bin/deploy.sh --reconcile
   sudo docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' achilles-staging-server-1 | grep '^ACHILLES_S3_ENDPOINT='
   ```
5. Start the timer again and smoke:

   ```bash
   sudo systemctl start achilles-staging-deploy.timer
   sudo /opt/achilles-staging/bin/smoke-s3.sh
   ```

Objects uploaded to R2 after the switch are not on SeaweedFS, and there is no reverse
migration script; go back knowing that files written in external mode stay in R2 until
someone copies them back by hand. Remove the R2 keys file from the VM when it is no longer
needed.

## Changing the stack

`compose.yaml`, `edge/Caddyfile` and `deploy/local/init-s3.sh` are read from the deployed commit, so a
change to them reaches staging with the next deploy (`web.Caddyfile` is baked into `achilles-web`).
A change to the network in `compose.yaml` is the
exception: it needs a `down` first (see "Changing the network"). The scripts in `/opt/achilles-staging/bin/` and
the systemd units change only when the owner runs `install.sh` again from `repo/`:

```bash
sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh --start
```

For the external-S3 change (W4-10) that install runs right after the merge, before the
first timer deploy of the new commit. Until it does, the old `lib.sh` in `/opt/achilles-staging/bin/`
drives Compose without `--profile seaweedfs`: the old media inspect then reports SeaweedFS
absent from the target services while its container is still running, so timer deploys
defer over any live session and SeaweedFS does not start on a fresh `up`; the new Egress
environment values in `compose.yaml` also change Egress's config hash, so the first new
deploy recreates Egress once (through the same media deferral). Running `install.sh` from
the new checkout first installs the profile-aware scripts, after which deploys behave as
described above.

Staging can add local rules to the web server: files named `*.local` in `repo/deploy/staging/edge/` hold
directives for the app site. Caddy sorts directives by kind, so write a rule as a `handle` block with a
named matcher, and it is tried before the `handle` blocks of `Caddyfile`. Git ignores these files, so a
deploy keeps them, and a restart of `caddy` reads them again. Load a change with
`docker exec achilles-staging-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`.

- Caddy's uid must be able to read each file (mode `0644`) and to list the directory (mode `0755`). The
  import is a pattern, because a host without local rules has no such file, and Caddy takes a pattern
  without a match as no rule. So ask the web server after each change whether the rule answers.
- Matcher names are shared by all files and `Caddyfile`, so each name is used once.
- A file with an error, or one Caddy cannot read, fails that reload and the next deploy, and the rules
  that run stay. A restart of `caddy` does not come up until the file is mended or removed. The timer does
  not try the failed release again: mend the file, then run `deploy.sh --retry`.
- A release from before this import does not read the files, so a rollback to one runs without them.

`deploy/local/tests/edge_local_rules_check.sh` checks this with a real Caddy.

## Changing the network

Compose cannot change the IPAM settings (subnet, `ip_range`, `gateway`, a static `ipv4_address`) of
a network that containers use. Tried on Docker Compose 2.40.3, the version on the VM, a plain deploy
does one of these, and none of them fails cleanly:

- `deploy.sh` runs `up postgres` first. Compose stops PostgreSQL, cannot remove the network because
  the other containers still use it, and the rollback `up` that follows starts PostgreSQL with no
  address on the network while its health check still passes.
- A full `up` or `rollback.sh` on the running stack recreates the network, but containers whose own
  settings did not change are only reconnected, and Caddy comes back with a dynamic address instead
  of `10.203.71.10`.
- Any `up` that recreates the network reattaches a container that is already running without its
  service alias: the container keeps running, but its service name no longer resolves. This is what
  happened in the W3-12 change (below): PostgreSQL lost the name `postgres` and `migrate` failed.

Only a `down` followed by a deploy creates every container on the new network with its planned
address. So a change to the network in `compose.yaml` ships with the deploy timer stopped and goes
through the runbook below. The runbook follows the usual shape of a change record: purpose, risk,
impact, pre-checks, steps, verification and a rollback plan (ITIL 4 change enablement), with the
rollback trigger written down before the change (Google SRE book, "Managing change": roll back
safely when problems arise).

### Runbook: apply the address plan (W3-12)

**Purpose.** Move the running network from no `ip_range` to the address plan above: dynamic pool
`.64/26`, LiveKit from `.240` to `.11`.

**Risk.** Medium. Every container is recreated. Volumes stay (`down` never gets `-v`), so the
database, the uploads and Caddy's CA are kept. A failed deploy leaves staging down until the rollback
below runs.

**Expected downtime.** About 2 minutes: from step 6 to the end of step 8. A normal deploy takes 22
seconds on the VM (journal, 2026-12-10). This one also stops every container and starts it cold. Book
a 30-minute window for the checks.

**Who.** The owner, on the VM, with sudo. Every command below is meant to be copied as it stands.
Run the blocks in one shell, one line at a time, and stop at the first command that fails: a later
line can open a port that the failed one was meant to close. Steps 1 and 2 save `OLD` and `TARGET`
to `/root/network-change.txt`; in a new shell, load them again with
`eval "$(sudo cat /root/network-change.txt)"`. Step 1 also appends Caddy's volume names to
`/root/network-change-volumes.txt`, which a retry keeps.

**0. Before the pull request merges: stop the deploy timer.**

```bash
sudo systemctl stop achilles-staging-deploy.timer
systemctl is-active achilles-staging-deploy.service   # wait until it prints "inactive"
```

Then merge, and wait until the `staging-images` workflow for the merge commit has passed.

**1. Record the current state.**

```bash
OLD="$(sudo cat /opt/achilles-staging/state/current-sha)"
echo "OLD=$OLD" | sudo tee /root/network-change.txt
sudo docker inspect achilles-staging-caddy-1 --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' | sudo tee -a /root/network-change-volumes.txt
sudo ls /opt/achilles-staging/state/      # neither pinned nor failed-sha may be there (see Rollback for a retry)
sudo docker network inspect achilles-staging_achilles --format '{{json .IPAM.Config}}'
sudo docker ps --format '{{.Names}} {{.Status}}'
sudo /opt/achilles-staging/bin/firewall.sh --check
```

**2. Pre-checks.** Each must hold before you go on.

```bash
df -h / /var/backups/achilles-staging     # at least 5 GB free
sudo docker pull ghcr.io/rantai-dev/achilles-server:staging >/dev/null
TARGET="$(sudo docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ghcr.io/rantai-dev/achilles-server:staging)"
echo "TARGET=$TARGET" | sudo tee -a /root/network-change.txt   # the merge commit or a later main commit, never $OLD
sudo docker pull "ghcr.io/rantai-dev/achilles-server:sha-$TARGET" >/dev/null   # pulled now, not during the downtime
sudo docker pull "ghcr.io/rantai-dev/achilles-web:sha-$TARGET" >/dev/null
```

If `TARGET` equals `OLD`, stop here: the deploy in step 8 would find nothing new and leave the stack
down.

**3. Back up.**

```bash
sudo systemctl start achilles-staging-backup.service   # dumps, then restore-tests the dump
sudo cat /opt/achilles-staging/state/last-backup        # today's time and result=ok
```

**4. Check out the target commit and preview.**

```bash
sudo git -C /opt/achilles-staging/repo fetch origin
sudo git -C /opt/achilles-staging/repo checkout --detach "$TARGET"
sudo /opt/achilles-staging/repo/deploy/staging/bin/recreate-network.sh --dry-run
```

The preview lists `MISMATCH` lines (no `ip_range`, LiveKit at `.240`, PostgreSQL at `.2`) and the
`down` it would run.

**5. Nothing else may run.** Step 0 stopped the timer, and the script takes the deploy lock. Confirm
`sessions=0` with `sudo /opt/achilles-staging/bin/deploy.sh --media-status` before taking the stack
down, and do not start a deploy, rollback, restore or backup by hand until step 8 is done.

**6. Take the stack down (downtime starts).**

```bash
sudo /opt/achilles-staging/repo/deploy/staging/bin/recreate-network.sh
```

It saves the invite links, then runs `compose down --remove-orphans`, which removes the containers
and the network and keeps every volume. Go on only when its last line says the stack is down: if the
`down` failed, step 7 would move the firewall off `.240` while `OLD`'s LiveKit still listens there.

**7. Install the scripts and the firewall for LiveKit's new address.**

```bash
[ -z "$(sudo docker ps -q --filter label=com.docker.compose.project=achilles-staging)" ] \
  && sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh \
  && sudo /opt/achilles-staging/bin/firewall.sh --check
```

The first line refuses to go on while any container of the stack still runs. `install.sh` gets no
`--start`, so the timer stays stopped.

The stack is down here, so on the way forward LiveKit's ports are never open without a filter: the
old jumps for `.240` go away while nothing listens there, and the jumps for `.11` exist before LiveKit
starts. The one exception is a failed step 8, below.

**8. Deploy (downtime ends).**

```bash
sudo systemctl start achilles-staging-deploy.service    # returns when the deploy is done
sudo cat /opt/achilles-staging/state/last-deploy        # "<time> <sha> ok"
sudo cat /opt/achilles-staging/state/current-sha        # must not be $OLD
```

The deploy took effect only when `current-sha` moved away from `$OLD`: an old `ok` line stays in
`last-deploy` when the deploy stops early. The sha may be a main commit newer than `$TARGET` if main
moved after step 2; that is fine, it contains this change.

`deploy.sh` runs as on any tick. It starts PostgreSQL on `OLD`'s `compose.yaml`, takes the pre-deploy
dump, then starts PostgreSQL on `TARGET`'s `compose.yaml`, which recreates the network with the plan
(only PostgreSQL uses it at that moment), migrates and starts the rest. Recreating the network
reattaches the running PostgreSQL container without its alias `postgres`, so `deploy.sh` checks the
name after every PostgreSQL start and recreates the container when the name is missing; the journal
then shows `postgres is not reachable by its service name; recreating its container`. Step 7
installed that `deploy.sh`, from `TARGET`.

What happened when this runbook first ran (W3-12, 2026-12-10): the `deploy.sh` of that commit did
not have the check yet. Step 8 failed twice with `fail-migrate` (the journal said only `migrate
failed`; the error was "failed to lookup address information: Temporary failure in name
resolution"), because PostgreSQL's `DNSNames` held only its container name and id. It was recovered
by hand on `TARGET`'s `compose.yaml`: recreate PostgreSQL, migrate, start the stack, then write the
state the way `deploy.sh` does:

```bash
sudo bash -c '. /opt/achilles-staging/bin/lib.sh && stg_lock \
  && stg_compose up -d --wait --no-deps --force-recreate postgres </dev/null \
  && stg_compose run --rm --no-deps server migrate </dev/null \
  && stg_up -d --wait --remove-orphans'
sudo /opt/achilles-staging/bin/recreate-network.sh --check   # every line "ok"
```

Then the state was written the way a successful `deploy.sh` writes it, for the release in
`release.env`, and step 9 ran:

```bash
sudo bash -c '. /opt/achilles-staging/bin/lib.sh && new="$(stg_release_sha)" \
  && stg_state_set previous-sha "$1" && stg_state_set current-sha "$new" && stg_state_clear failed-sha \
  && stg_state_set last-deploy "$(date -u +%Y-%m-%dT%H:%M:%SZ) $new ok"' _ "$OLD"
```

The state block needs `OLD` in the shell; in a new one, load it first with
`eval "$(sudo cat /root/network-change.txt)"`. With the check in `deploy.sh` this is no longer
needed. Use it only when step 8 fails with `migrate failed`, `release.env` names the new release
(`sudo cat /opt/achilles-staging/state/release.env`), and `recreate-network.sh --check` reports a
container that does not answer to its service name. Any other failure, `postgres failed to start`
included, goes to the rollback at once: by then `deploy.sh` has already put `OLD` back in
`release.env` and started `OLD`'s stack, with LiveKit's `.240` unfiltered.

If the service failed or `current-sha` is still `$OLD`, start the rollback at once. A failure before
`deploy.sh` starts `OLD`'s PostgreSQL (a pull or the fetch) leaves the stack down. A failure after
that and before `migrate` (the dump, the checkout of `TARGET`, `TARGET`'s PostgreSQL) brings `OLD`'s
whole stack back up by itself, with LiveKit on `.240`, which the firewall from step 7 does not filter:
LiveKit's media ports are open to every source until the rollback's `install.sh` line runs.

**9. Verify.**

```bash
sudo /opt/achilles-staging/bin/recreate-network.sh --check   # every line "ok", exit 0
sudo /opt/achilles-staging/bin/smoke-s3.sh                    # S3 through :8444 and /ready on :8443
sudo /opt/achilles-staging/bin/smoke-livekit.sh               # media through the new address
sudo /opt/achilles-staging/bin/firewall.sh --check
```

Then sign in at `https://192.168.18.171:8443` from a LAN machine and open a chat.

**10. Start the timer again,** only after every check in step 9 passed.

```bash
[ "$(sudo cat /opt/achilles-staging/state/current-sha)" != "$OLD" ] \
  && sudo /opt/achilles-staging/bin/recreate-network.sh --check >/dev/null \
  && sudo systemctl start achilles-staging-deploy.timer
systemctl list-timers 'achilles-staging-*'
```

The timer starts only when the deploy moved `current-sha` and the network matches the plan. After a
failed step 8 it stays stopped: run the rollback instead.

**Rollback trigger.** Roll back if step 8 does not end in `ok`, or if a check in step 9 fails and is
not fixed within 15 minutes.

**Rollback.**

```bash
sudo git -C /opt/achilles-staging/repo checkout --detach "$OLD" \
  && sudo /opt/achilles-staging/bin/recreate-network.sh \
  && sudo /opt/achilles-staging/repo/deploy/staging/bin/install.sh \
  && sudo /opt/achilles-staging/bin/rollback.sh "$OLD"
sudo /opt/achilles-staging/bin/recreate-network.sh --check      # every line "ok" for OLD's plan
sudo /opt/achilles-staging/bin/smoke-s3.sh
sudo /opt/achilles-staging/bin/firewall.sh --check
sudo test -s /opt/achilles-staging/state/pinned && sudo systemctl start achilles-staging-deploy.timer
```

The timer starts only when `rollback.sh` wrote `pinned`, so it deploys nothing. If the chain stopped
early, `pinned` is missing (unless an earlier rollback left it) and the timer stays stopped: fix the
failed command and run the chain again.

The four commands are chained so that the first failure stops the rest. `recreate-network.sh` takes
the stack down when it runs the new plan (a failed step 9) and does nothing when `deploy.sh` already
brought `OLD` back (a failed step 8). The `down` comes first for the same reason as in step 6:
`rollback.sh` alone would bring Caddy back on a dynamic address. `install.sh` puts `OLD`'s firewall
back on `.240` while LiveKit is down or already on `.240`. `rollback.sh` writes `pinned`.

Leave `pinned` in place. `rollback.sh` marks `TARGET` in `failed-sha` only when `TARGET` was running,
and with the pin gone the next tick would deploy the network change onto the live stack, the failure
described at the top of this section. To try again, run this runbook from step 1 (step 1 then shows
`pinned`), and right before step 8 run `sudo /opt/achilles-staging/bin/deploy.sh --unpin` and
`sudo /opt/achilles-staging/bin/deploy.sh --retry`. The database keeps any migration `TARGET` ran; see
"Roll back" for when to restore the pre-deploy dump. Tell the desk, which reopens the ticket.

**After the change.** Every later deploy uses a `compose.yaml` with the same plan, so `deploy.sh`
needs nothing special. The `down` in step 6 leaves the old Caddy container's anonymous volumes
behind: its image declares `VOLUME /data /config`, which this stack does not use (Caddy's CA is in
`caddy-data`). They are the 64-character hex names in `/root/network-change-volumes.txt` from step 1;
once step 9 passed, `sudo docker volume rm <name>` removes each. Never remove a volume whose name
starts with `achilles-staging_` (the file lists Caddy's two named ones too): those hold the database,
the uploads and Caddy's CA. A rollback to a commit from before this change is a network change too: use
the rollback above, not `rollback.sh` alone. The backup timer kept running through the window.
