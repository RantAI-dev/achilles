# Long-run soak test

Keeps a LiveKit-compatible media server under changing load for hours on a closed Docker network, then judges whether it holds.

## Commands

Run from `apps/web`:

```sh
# 8-hour run
bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --out /tmp/soak-run

# 20-minute rehearsal (includes a 2-minute empty drain at the end)
bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --minutes 20 --seed 42 --out /tmp/soak-rehearsal

# Re-read a finished or stopped folder and regenerate report.md
bun rig/media/soak/soak.ts --report /tmp/soak-rehearsal
```

## What runs

- **Calm room:** three people (`ana`, `ben`, `cleo`) in one browser container (640x360 camera + mic). Every hour (rehearsal: every 6 min) one person reloads in turn; that minute is marked and not judged.
- **Overloaded room:** `livekit/livekit-cli:v2.20.1` (`lk load-test`, credentials via environment variables only) through a `rate400` shaping sidecar, alternating on/off (10 min in 8 h run, 2 min in rehearsal).
- **Churn:** two to three short rooms at a time staying 20–90 s, leaving via SIGTERM, SIGKILL, or `docker network disconnect` (half of cuts return after 5–20 s).
- **Office cut:** 15 people in one room cut off together once per hour (rehearsal: every 7 min). Odd rounds return after 12 s; even rounds stay gone.
- **Rest:** every 30 min (rehearsal: every 5 min) churn and overload stop; after 90 s, server working-set memory (`memory.current - file`), open files, threads, joins so far, and returns so far are recorded.
- **Empty drain:** at the end everybody leaves (including the calm room) and the server stands empty for 10 min (rehearsal: 2 min inside the 20).

## Needs

- **Memory budget:** designed to stay under 3.5 GB total across all containers on an 8 GB host. (Exact measured peak updated after rehearsal run.)
- **Disk:** stops itself if free disk drops below 5 GB or free memory drops below 500 MB. Container logs are capped (`max-size=10m`, `max-file=2`).
- **Images:**
  - `livekit/livekit-cli:v2.20.1` (181 MB)
  - `achilles-w3128-shaped-chrome:local` (3.84 GB) — or `selenium/standalone-firefox:latest` (3.27 GB)
  - `debian:trixie-slim` (120 MB)
  - Server image from `--recipe` (e.g. `livekit/livekit-server:v1.14.1` 153 MB, or `rust:1.97-slim-bookworm` 1.25 GB)
- **Processors:** shares cores comfortably on 4+ CPUs; supports `--cores 0-3`.

## Output files

- `config.json`: run settings and seed
- `acts.ndjson`: every join, leave, kill, cut, return, rest, reload, drain, and stop reason
- `samples.ndjson`: one snapshot every 10 s (load, free memory, free disk, server memory/CPU/files/threads/pid/restarts/panics, API rooms vs expected, joins/returns so far)
- `calm-minutes.ndjson`: per-minute calm-room frozen time, sound gone, disconnects, reconnects
- `report.md`: `PASS`/`FAIL`, all nine judged rows, rest table with memory per join, empty drain reading, and resource needs

## What it can not tell

- A 20-minute rehearsal cannot judge memory growth over hours; the Memory row prints `too short to tell`.
- `lk load-test` generates synthetic media and does not exercise browser decode/encode paths in churn, overload, or office rooms.
- If the host cannot read `/proc/<pid>/fd` and the server image lacks `sh`, open files are reported as `unknown` and the row is `can-not-tell` (never `holds`).
- Does not measure lip sync or multi-server comparison ratios (use `run/one.ts` and `compare/` for those).
