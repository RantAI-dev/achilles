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

- **Calm room:** three people (`ana`, `ben`, `cleo`) in one browser container (640x360 camera + mic). Every hour (rehearsal: every 6 min) `ana` or `ben` reloads in turn; that minute is marked and not judged. `cleo` never joins again: in the last of these minutes (after 7 h in an 8-hour run) only the signalling is lost, and the same session has to come back.
- **Overloaded room:** `livekit/livekit-cli:v2.20.1` (`lk load-test`, credentials via environment variables only) through a `rate400` shaping sidecar, alternating on/off (10 min in 8 h run, 2 min in rehearsal).
- **Churn:** two to three short rooms at a time staying 20–90 s, leaving via SIGTERM, SIGKILL, or `docker network disconnect` (half of cuts return after 5–20 s).
- **Office cut:** 15 people in one room cut off together once per hour (rehearsal: every 7 min). Odd rounds return after 12 s; even rounds stay gone.
- **Rest:** every 30 min (rehearsal: every 5 min) churn and overload stop; after 90 s, server working-set memory (`memory.current - file`), open files, threads, joins so far, and returns so far are recorded.
- **Empty drain:** at the end everybody leaves (including the calm room) and the server stands empty for 10 min (rehearsal: 2 min inside the 20).

## Needs

- **Memory:** 3 GB ceiling for the sum of all container limits plus the driver (server `1024m`, calm browser `1216m`, driver `128m`, overload host `16m`, shaper sidecars `64m` x 2, overload `192m`, churn `64m` x 3, office `160m` = `3056 MB`). Stops itself below 500 MB free host memory.
- **Processors:** at most 4 cores total enforced by `--cores` (defaults to `0-3` when the machine has at least 4 CPUs; fails asking for `--cores` below 4). Individual container CPU caps may sum above 4 (browser `2.0`, server `1.0`, overload `0.5`, office `0.5`, churn `0.3` each, driver `0.2`, overload host `0.1`) so bursts during joins do not starve a container.
- **Overloaded room:** intentionally drops participants under `rate400`, so it is excluded from `People` (it is still checked in `Rooms` after `overload-stop`). If `overload` fails to start, exits early, has unknown drops, or drops zero packets, minutes from that `overload-start` until the next `overload-start` are excluded from both sides of the calm comparison and counted.
- **Rooms and People timing/faults:** samples record `apiFrom`/`apiTo` around the room-list call and re-snapshot expected counts at `apiFrom`. `People` treats a room with an act up to `apiTo` as unsettled; `Rooms` requires `apiFrom >= startCheck` and `apiTo < closedUntil` to flag a lingering room; `The office` requires `apiTo <= office-end` for its final sample. Rig faults affecting a closed room window (up to `min(closedUntil, startCheck + 15 s)`) or a `People` check are skipped and counted; either row turns `can-not-tell` if more than 5% are skipped.
- **Disk:** at most 8 GB for images, logs, and results together. Container logs are capped (`max-size=10m`, `max-file=2`). Stops itself when free disk drops below `--keep-free-gb` (default `12` GB) on either the output folder's disk or Docker's root directory (both are checked and printed).
- **Images (measured on build host):**
  - `achilles-w3128-shaped-chrome:local` — `3.84 GB` (built locally only; a smaller image such as Debian slim + Chromium + `iproute2` or `chromedp/headless-shell` could reduce disk usage, not changed yet)
  - `selenium/standalone-firefox:latest` — `3.27 GB` (pullable; optional, only for `--browser firefox`)
  - `livekit/livekit-cli:v2.20.1` — `181 MB` (pullable)
  - `livekit/livekit-server:v1.14.1` — `153 MB` (pullable)
  - `debian:trixie-slim` — `120 MB` (pullable)
  - `rust:1.97-slim-bookworm` — `1.25 GB` (pullable; used by recipes with a binary)
  - With Chrome + LiveKit: `4.29 GB` total images. With Chrome + `rust:1.97-slim-bookworm`: `5.39 GB` total images (fits in 8 GB with logs/results).

## Output files

- `config.json`: run settings and seed
- `acts.ndjson`: every join, leave, kill, cut, return, rest, reload, drain, and stop reason
- `samples.ndjson`: one snapshot after each 10 s pause plus the time one sample takes (load, free memory, free disk, server memory/CPU/files/threads/pid/restarts/panics, API rooms vs expected, joins/returns so far)
- `calm-minutes.ndjson`: per-minute calm-room frozen time, sound gone, disconnects, reconnects
- `report.md`: `PASS`/`FAIL`, all nine judged rows, rest table with memory per join, empty drain reading, and resource needs

## What it can not tell

- A 20-minute rehearsal cannot judge memory growth over hours; the Memory row prints `too short to tell`.
- Growth in the first hour is treated as warming up and is not judged as a leak.
- Memory, open files, and threads are judged at rests only, so growth that exists under load and is given back in 90 quiet seconds is not seen.
- Memory is judged from the first rest after the first hour to the last and their trend; one higher rest between is named in the row detail and does not fail.
- An `lk` container that ends early counts as a fault of the rig up to 5%; the report names the count and redacted last log lines under `## Early lk exits` (up to 20, then `and n more`).
- The panic search misses lines that `docker logs` could not return.
- After `kill -9` of the runner, containers and the run network stay behind. Find and remove them by label:
  ```sh
  docker ps -a --filter label=achilles.media-rig
  docker rm -fv $(docker ps -aq --filter label=achilles.media-rig=<run>)
  docker network rm $(docker network ls -q --filter label=achilles.media-rig=<run>)
  ```
- `lk load-test` generates synthetic media and does not exercise browser decode/encode paths in churn, overload, or office rooms.
- If the host cannot read `/proc/<pid>/fd` and the server image lacks `sh`, open files are reported as `unknown` and the row is `can-not-tell` (never `holds`).
- Does not measure lip sync or multi-server comparison ratios (use `run/one.ts` and `compare/` for those).
