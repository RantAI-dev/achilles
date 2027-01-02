# Two-door plan for the web app

This page is the plan for how the web app moves from in-memory fixtures to the Rust server. The work
items live in `BACKLOG.md`.

## Two doors

The web app is one app. It runs behind two doors.

Door 1 is Vercel. It runs the full demo on fixtures in the browser. No server is involved.

Door 2 is local, staging, and production. It runs the real product against the Rust server. A module
is real when both the server's `capabilities` and the web's migrated-module list include it.

Locally, with `VITE_HYBRID_DEMO=true`, modules the server does not back yet still run on the demo
transport, and their writes stay in the browser. In staging and production, those modules are hidden.

## How it works

There is one UI. A transport router sends each module either to the Rust server or to the in-process
demo transport in `apps/web/src/demo/`. The demo transport answers the same `/v1` routes and the same
WebSocket frames as the server.

UI components never branch on the mode. Only the transport layer does.

Types come from the server's OpenAPI document, `apps/web/src/api/openapi.json`, and the generated
`apps/web/src/api/schema.gen.ts`. The suite in `tests/contract/` runs against the server. For migrated
modules, it also runs against the demo transport, so both sides must pass the same checks.

## Data

The fixtures in `apps/web/src/demo/fixtures/` are the only dummy data. Every entity in them has a
deterministic UUID. Door 1 serves them in the browser.

`achilles-server seed-dev <path>` loads the same people, org, teams, and channels into local PostgreSQL,
through the domain services. It runs in development only. Room photos (`room-media.json`) go through
blob storage. Photos attach to calendar rooms, so they need `calendar.json` and the `ACHILLES_S3_*` variables. Without either, `seed-dev` skips the photos, prints one `seed-dev warning:` line that names the missing reason, and still seeds everything else.

Production never runs `seed-dev`, and it never copies a development database. It starts empty. The
owner runs `achilles-server bootstrap --org <name> --owner <email>` once, then invites everyone else.

## Server commands

- `achilles-server` serves the API and the WebSocket.
- `achilles-server migrate` applies migrations. It runs as a deploy step, never on boot.
- `achilles-server seed-dev <path>` loads the development fixtures. It refuses to run unless
  `ACHILLES_ENV=development`.
- `achilles-server bootstrap --org <name> --owner <email>` creates the first org and owner, and prints
  an invite link to set the password.
- `achilles-server openapi` prints the OpenAPI document to stdout; `scripts/gen-api.sh` writes it to
  `apps/web/src/api/openapi.json`.

Subcommands log to stderr.

## Environment

| Variable | Set in | What it does |
| :--- | :--- | :--- |
| `VITE_API_MODE` | web | `demo` (the default when unset) or `api`. Chooses whether modules use the server. |
| `VITE_HYBRID_DEMO` | web | `true` keeps unbacked modules on the demo transport, with their writes in the browser. Leave it off in staging and production. |
| `VITE_API_BASE_URL` | web | Base URL of the API. Empty means same origin. |
| `VITE_WS_BASE_URL` | web | Base URL of the WebSocket. Empty means derived from the API base. |
| `ACHILLES_ENV` | server | The environment name. `seed-dev` runs only when it is `development`. |
| `DATABASE_URL` | server | PostgreSQL connection string. This variable alone lets the server boot. |
| `ACHILLES_AUTH_SIGNUP_MODE` | server | `invite_only` (the default) or `open`. `open` is refused at boot until email verification exists. |
| `ACHILLES_AUTH_EMAIL_VERIFICATION` | server | `off` (the default) or `required`. `required` is refused at boot until email delivery exists. |
| `ACHILLES_SESSION_TTL_SECONDS` | server | Seconds a session may live in total. Default 604800 (7 days). Range 300 to 7776000. |
| `ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS` | server | Seconds a session may stay unused. Default 259200 (3 days). Range 300 to 7776000, never greater than the TTL. |
| `ACHILLES_WEB_ORIGIN` | server | Origin the web app lives on. Default `http://localhost:5173`. Invite and reset links point here. |
| `ACHILLES_TRUSTED_PROXIES` | server | Comma-separated proxy IPs or CIDRs whose `X-Forwarded-For` may be trusted. Default empty: never trust the header. |
| `ACHILLES_CORS_ALLOWED_ORIGINS` | server | Origins allowed to call `/v1` with credentials. |
| `ACHILLES_WS_ALLOWED_ORIGINS` | server | Origins allowed to open the WebSocket at `/v1/ws`. |
| `ACHILLES_COOKIE_SECURE` | server | Sets the `Secure` flag on the session cookie. Defaults to true. Set it to `false` for the local trial over plain `http://localhost`, or the browser drops the cookie. |
| `ACHILLES_S3_ENDPOINT` | server | S3 origin the server calls. Set this with bucket and keys to enable blob storage. |
| `ACHILLES_S3_PUBLIC_ENDPOINT` | server | S3 origin that presigned URLs use in the browser. Defaults to `ACHILLES_S3_ENDPOINT`. It must be its own origin, never `ACHILLES_WEB_ORIGIN` or any `ACHILLES_CORS_ALLOWED_ORIGINS` entry, because uploaded HTML must not run on the app's origin. |
| `ACHILLES_S3_BUCKET` | server | S3 bucket name for blobs. Required when S3 is configured. |
| `ACHILLES_S3_REGION` | server | S3 region for SigV4 signing. Default `us-east-1`. |
| `ACHILLES_S3_ACCESS_KEY_ID` | server | S3 access key ID. Required when S3 is configured. |
| `ACHILLES_S3_SECRET_ACCESS_KEY` | server | S3 secret access key. Required when S3 is configured. |
| `ACHILLES_S3_TIMEOUT_MS` | server | Milliseconds allowed for the server S3 sequence on upload complete. Default 30000. Range 500 to 120000. |
| `ACHILLES_BLOB_UPLOAD_TTL_SECONDS` | server | Lifetime in seconds of a presigned upload URL. Default 900. Range 60 to 3600. |
| `ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS` | server | Lifetime in seconds of a presigned download URL. Default 300. Range 30 to 3600. |
| `ACHILLES_BLOB_MAX_SIZE_BYTES` | server | Maximum blob size in bytes. Default 26214400. Range 1 to 104857600. |
| `ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES` | server | Maximum size in bytes of a file uploaded in parts. Default 1073741824. Range 16777216 to 4294967296. |
| `ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS` | server | Lifetime in seconds of a presigned link that plays a Drive or shared video or audio file. Range 30 to 900. Not set, it follows `ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS`. |
| `ACHILLES_MEDIA_PLANE` | server | `livekit` (the default) or `noop` (allowed only when `ACHILLES_ENV` is `development` or `test`). |
| `ACHILLES_LIVEKIT_URL` | server | LiveKit server origin (`http` or `https`) the server calls. Set with key and secret to enable meetings. |
| `ACHILLES_LIVEKIT_API_KEY` | server | LiveKit API key for signing join and Twirp JWTs and verifying webhooks. |
| `ACHILLES_LIVEKIT_API_SECRET` | server | LiveKit API secret (at least 32 bytes) paired with `ACHILLES_LIVEKIT_API_KEY`. |
| `ACHILLES_LIVEKIT_PUBLIC_URL` | server | WebSocket origin (`ws` or `wss`) returned to browsers for LiveKit. Defaults to `ACHILLES_WEB_ORIGIN` with `ws`/`wss`. |
| `ACHILLES_LIVEKIT_EGRESS_ENABLED` | server | `true` or `false`. Default `false`. `true` needs a complete media plane and S3, or the server refuses to start. A complete media plane is the LiveKit URL, key and secret, or `ACHILLES_MEDIA_PLANE=noop` (development and test only, so the flag may be `true` there without LiveKit). `true` allows starting a recording, adds the `meetings.recording` capability and switches on the sweep that stops stray Egress jobs. With `false` that sweep stays off and stray Egress jobs are not stopped, while the reconcile loop still tracks active recordings (`starting`, `recording`, `stopping`) when an egress plane is configured. |
| `ACHILLES_RECORDING_ORG_QUOTA_BYTES` | server | Per-organization recording quota in bytes. Range 1 to 10995116277760. Default 53687091200 (50 GiB). Recordings in `processing` and `ready` count toward it. Empty means the default. |
| `ACHILLES_RECORDING_TEMPLATE_URL` | server | Absolute `http` or `https` URL of the recording template page that Egress loads, with a host and at most 2048 bytes. No query, fragment or user information. Empty means unset. Unset with `ACHILLES_LIVEKIT_EGRESS_ENABLED=true` and LiveKit, the server warns once at startup, and a recording of a room with no published media will time out. Staging sets `http://web:8080/recording-template.html` unless `staging.env` sets the variable; an empty value there turns the template off and Egress uses LiveKit's default template. |
| `ACHILLES_RECORDING_BACKEND` | server | Which recorder makes a new recording: `egress` (default, also when empty) or `rust`. Any other value stops the start. `rust` needs a complete media plane, S3 and `ACHILLES_RECORDING_LOG_KEY`, or the server refuses to start and names the variable. With `rust` a start is allowed and the `meetings.recording` capability is added whatever `ACHILLES_LIVEKIT_EGRESS_ENABLED` says. A `rust` recording is made by a recorder program outside the server: with none running, a start ends as failed after about a minute. A recording keeps the recorder it started with, so after a change of this setting, a running one is still stopped and finished. |
| `ACHILLES_RECORDING_LOG_KEY` | server | Master key for raw recording logs: standard base64, with padding, of exactly 32 random bytes. Empty or only white space means unset. Unset, the server starts as usual, unless `ACHILLES_RECORDING_BACKEND` is `rust`. A value with white space around a key, or any value that is not the base64 of exactly 32 bytes, stops the start; the message names the variable, never the value. With `rust`, the key of each recording is derived from it. A secret: pass it only in the server's environment, never on a command line, in the database or in a backup. |
| `ACHILLES_S3_PUBLISH_PORT` | compose | Host port published on `127.0.0.1` for local SeaweedFS S3 port 8333. Default 8333. |

## Going back to an older server

A server from before the recording state `composing` does not know that state: the recording list of
a meeting that has such a row answers with an error. It does not read the recorder of a row either,
and takes every running recording for one of Egress. So:

- Going back to such a binary is safe until the first recording with `ACHILLES_RECORDING_BACKEND=rust`
  has been made.
- After that, set the variable back to `egress` first, let the `rust` recordings end and be prepared,
  and only then change the binary. Or fix forward.

They have ended when the first query answers 0. On the page, none of them says "Preparing" any more.
The second counts the recordings whose temporary objects are still being deleted, and has to answer 0
too, because an older server does not delete them. That can take a day after the last recording.

```sql
SELECT count(*) FROM meeting_recordings
WHERE recorder_backend = 'rust' AND status NOT IN ('ready', 'failed');

SELECT count(*) FROM meeting_recording_purges;
```

An older server also calls every finished recording an MP4 file, in its answers and in the name of a
download. For a WebM file made by a `rust` recorder that is wrong, while the stored file keeps its own
type. Right after going back, play one such recording and download it.

## Before the release without the document routes

This release has no worker for imports, document updates or the pins of pictures in documents. The
release before it has them. So let that release finish the work first. While it still runs, each of
these counts has to be 0. Otherwise do not upgrade.

Imports that wait or run. One whose lease has expired counts as running:

```sql
SELECT count(*) FROM office_import_jobs WHERE status IN ('queued', 'running');
```

Documents with updates that are not in a snapshot yet:

```sql
SELECT count(*) FROM crdt_heads WHERE pending_since IS NOT NULL;
```

Documents and older versions that still wait for a pin on a picture:

```sql
SELECT (SELECT count(*) FROM crdt_heads WHERE pins_incomplete)
     + (SELECT count(*) FROM crdt_snapshots WHERE repin_at IS NOT NULL);
```

Documents, spreadsheets and presentations of the old editors, the Trash included. Nothing opens them
after the upgrade:

```sql
SELECT count(*) FROM workspace_assets WHERE kind IN ('doc', 'sheet', 'slide');
```

Keys of stored snapshots whose rows are gone. No release empties this table, and no code so far
stores such a key:

```sql
SELECT count(*) FROM crdt_snapshot_orphan_keys;
```

If a count is above 0, stop and settle what is left:

- Imports: wait for the server. If the count stays, the cause is in its log. Do not delete the rows,
  they hold the storage of the upload.
- Updates, pins and documents: save a copy of what has to stay, then delete the document for good
  from the Trash. That also clears its rows from the counts of updates and pins.
- Keys: delete the object with that key from the object store first, then its row. The row is the only
  record of the object.

Close every open document before you count, and count again right before the upgrade.

## Changing the recorder or the key of the recording logs

- Change `ACHILLES_RECORDING_BACKEND` while no meeting runs, and on every server at once. Two servers
  with different values start recordings with different recorders.
- Change `ACHILLES_RECORDING_LOG_KEY` only when the table `meeting_recording_log_keys` is empty. There
  is one master key, and a log written with the one before can not be read with the new one.

## Local trial

Run these commands in order:

```bash
docker compose up
achilles-server migrate
ACHILLES_S3_ENDPOINT=http://127.0.0.1:8333 ACHILLES_S3_BUCKET=achilles-local \
ACHILLES_S3_ACCESS_KEY_ID=achilles-local-access-key \
ACHILLES_S3_SECRET_ACCESS_KEY=achilles-local-secret-key \
ACHILLES_ENV=development achilles-server seed-dev apps/web/src/demo/fixtures
(cd apps/web && VITE_API_MODE=api VITE_HYBRID_DEMO=true bun run dev)
```

Vite proxies `/v1` to `localhost:8080`. The trial runs over plain `http`, so start the server with
`ACHILLES_COOKIE_SECURE=false`; with the default the browser drops the session cookie.

To enable meetings against the local LiveKit container from `docker-compose.yml` (whose key and secret
live in `deploy/local/livekit.yaml`), start the server with:

```bash
ACHILLES_LIVEKIT_URL=http://127.0.0.1:7880 \
ACHILLES_LIVEKIT_API_KEY=achilles-local-livekit-key \
ACHILLES_LIVEKIT_API_SECRET=achilles-local-livekit-secret-not-for-staging
```

To record a meeting against that container, the recording template runs in a second Vite server on
port 5174. Keep the app on `http://localhost:5173`, which is a secure context, so the microphone works.
Start the second server only for Egress runs:

```bash
(cd apps/web && bun run dev --port 5174 --strictPort --host 172.17.0.1)
```

`172.17.0.1` is the Docker bridge address on most Linux hosts; `ip -4 addr show docker0` shows yours.
The egress service reaches the host as `host.docker.internal`, which `extra_hosts` in
`docker-compose.yml` maps. Put these values in `.env` beside `docker-compose.yml`, which Compose reads:

```bash
ACHILLES_LIVEKIT_EGRESS_ENABLED=true
ACHILLES_RECORDING_TEMPLATE_URL=http://host.docker.internal:5174/recording-template.html
ACHILLES_LIVEKIT_URL=http://livekit:7880
ACHILLES_LIVEKIT_API_KEY=achilles-local-livekit-key
ACHILLES_LIVEKIT_API_SECRET=achilles-local-livekit-secret-not-for-staging
```

Then start the stack with the egress profile:

```bash
ACHILLES_LIVEKIT_CONFIG=./deploy/local/livekit-egress.yaml docker compose -p achilles --profile egress up -d --build --wait
```

Every seeded fixture user signs in with the development password `achilles-dev-password`:

- **Owner** (RantAI): `alex@rantai.test` (and `sam@brightline.test` for Brightline Legal)
- **Admin**: `chris@rantai.test`
- **Member**: `jordan@rantai.test`
- **Guest**: `taylor@northstar.test`

## Staging and production

Staging (W1-10) serves the door 2 web build and `/v1` from the same origin, behind one reverse proxy,
on one host. It runs PostgreSQL, S3, daily PostgreSQL backups with a tested restore, and
`achilles-server migrate` as a deploy step. It deploys from `main`.
`docs/staging.md` is the runbook: first install, deploy, rollback, backups, restore and the first
owner account.

Production is a copy of staging with its own environment variables and domain. Switching to production
needs no code change. Vercel remains door 1.

## Sign-in

Wave 1 uses email and password with invites only. That means `signup_mode=invite_only` and
`email_verification=off`. Invite and reset links are printed to the server log.

Open signup needs TE-1, which adds email verification. Google and other SSO arrive with W8-1.

## Migrating a module

A backend row ships the endpoints and the contract tests. Its web row adds the hooks, the demo handlers,
and the fixtures. It then rewires the views, gates whatever the server does not back yet, and deletes
the module's slice from `AchillesContext.tsx` and `seedData.ts`.

Lowering the size baseline is batched into sweeps. W8-6 deletes whatever remains.
