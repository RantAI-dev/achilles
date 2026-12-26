# Long-run soak test

Keeps a LiveKit-compatible media server under changing load for hours on a closed Docker network, then judges whether it holds.

## Commands

Run from `apps/web`:

```sh
# 8-hour run
bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --out /tmp/soak-run

# 28-minute rehearsal (includes a 2-minute empty drain at the end)
bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --minutes 28 --seed 42 --out /tmp/soak-rehearsal

# Re-read a finished or stopped folder and regenerate report.md
bun rig/media/soak/soak.ts --report /tmp/soak-rehearsal
```

## What runs

- **Calm room:** three people (`ana`, `ben`, `cleo`) in one browser container (640x360 camera + mic). Every hour (rehearsal: every 6 min) `ana` or `ben` reloads in turn, except in a rehearsal of 28 minutes or more (see the late page). An excuse belongs to that person: what the two others say about their connection counts, and the ways between them have to carry picture and sound. The numbers of such a minute stay out of the comparison. After a third failed try nothing is excused except the ways of that person, and the calm room is `can-not-tell` at best, as it is after any `calm-error` that no later try took back.
- **Clocks:** a page and the runner may be 5 s apart (`CLOCK_SLACK_MS`). An excuse begins that much before its reload and ends that much after it. What is said in the last 5 s before the calm room leaves counts as the leaving (`LEAVING_MS`), and the others may be told at the start that `cleo` came. What a page 4 s behind says in the first 4 s of the run is not counted.
- **Clocks of the logs:** `server.log` and `ends.log` are on wall time and the acts on the run's own clock. Every sample keeps the offset between them (`wallOffsetMs`). Both rows about connections read a time of a log twice, with the offset of the sample before it and with that of the sample after it, and an end that the two readings judge differently is `can-not-tell`. A folder without the offsets uses the `clock-step` acts. A step of more than 1000 ms makes both rows `can-not-tell`.
- **Sound:** a way that is silent for 95% or more of the judged time of one minute carried no sound, and the calm room fails. A measured minute is also bad for a way when more than `BAD_SOUND_SHARE` (0.1) of that time was silent, and a way fails with more than `MAX_BAD_MINUTES` (3) bad minutes in the whole run. Without the second rule a way that loses 94% of every minute would pass. The limit of a minute lies above every minute of every way that worked in earlier runs, also on a busy machine. Three bad minutes in 8 hours are left to the machine. A rehearsal on LiveKit confirms both numbers before the run that counts. Both numbers are fixed and the same for every server: compared with its own first hour, a way that is bad from the first minute on would set its own limit. The report names for each way the median share, the highest and the number of bad minutes. Voided minutes, minutes without a value and the ways of an absent person stay out.
- **The one who stays:** `cleo` never joins again. In the last reload slot, after more than 6 hours, only the signalling is lost, in a minute without overload and 2 minutes away from an overload, a rest and the joining, cut, return and end of an office. The client has 60 s to be connected and to say `reconnected` anew. It is asked every 2 s, and only the end of the 60 s is an error: a look that fails on the way is not. A rehearsal keeps 30 s away and, when it can not, takes the farthest minute. In a rehearsal of 28 minutes or more the signalling is lost at the first such minute from 11 minutes on, when the token of 10 minutes is over. A run that is no rehearsal and has no such minute is refused. `calm-reload-start` says how far it was (`distanceMs`). The join token of a person of the calm room lasts 10 minutes in a rehearsal and an hour otherwise (`calmTokenSeconds` in `config.json`, 3600 when a folder has none), so the return needs a token that the server gave later. `ben` is not reloaded in a rehearsal under 28 minutes: it is the same code as for `ana`, and a third marked minute would take one of fifteen from the calm room.
- **The late page:** somebody joins tracks that have sent for a long time. A microphone sends 50 packets a second, so after 23 minutes it has sent more than 65,536. In a rehearsal of 28 minutes or more `ana` reloads early as usual and again at the first good minute from 23 minutes on, with at least 3 minutes of the calm room left, the minute of the reload first. `ben` is not reloaded: every further reload takes a minute from the calm room. A shorter rehearsal has no late page and its report says so. In the run of 8 hours the reloads are late anyway.
- **One session, all the time:** once a minute `cleo` looks at its own session and track ids, and `ana` or `ben` at what they see of `cleo`. It fails on another id at any look, on `cleo` saying `disconnected` or `reconnecting`, on signalling lost that nobody took away, and on anybody being told that `cleo` left, came or ended a track, also inside an excused minute. Who loads the page again may be told that `cleo` came. It says "not shown" without ids, after more than 5 minutes without a look, when the planned loss was not seen or came while the first token was still good, after a `calm-error` of `cleo`, and, in a run that is no rehearsal, for less than 6 hours in one session.
- **Overloaded room:** `livekit/livekit-cli:v2.20.1` (`lk load-test`, credentials via environment variables only) through a `rate400` shaping sidecar, alternating on/off (10 min in 8 h run, 2 min in rehearsal). In a rehearsal of 28 minutes or more it is off for 3 minutes, so that the loss of signalling is 30 s away from it and the first two minutes of the late page have none. Few whole minutes with overload are left there, so that rehearsal says little about the calm room under overload.
- **Churn:** two to three short rooms at a time staying 20–90 s, leaving via SIGTERM, SIGKILL, or `docker network disconnect` (half of cuts return after 5–20 s).
- **Office cut:** 15 people in one room cut off together once per hour (rehearsal: every 7 min, from 28 minutes on every 9). Odd rounds return after 12 s; even rounds stay gone.
- **Rest:** every 30 min (rehearsal: every 5 min) churn and overload stop; after 90 s, server working-set memory (`memory.current - file`), open files, threads, joins so far, and returns so far are recorded.
- **Empty drain:** at the end everybody leaves (including the calm room) and the server stands empty for 10 min (rehearsal: 2 min inside its own length).

## Needs

- **Memory:** the sum of the container limits is 3,120 MB (server `1024m`, calm browser `1216m`, driver `128m`, connection recorder `64m`, overload host `16m`, shaper sidecars `64m` x 2, overload `192m`, churn `64m` x 3, office `160m`). With the connection recorder that is 48 MB over the 3 GB planned at first, which is accepted because the run stops itself below 500 MB free host memory.
- **Processors:** at most 4 cores total enforced by `--cores` (defaults to `0-3` when the machine has at least 4 CPUs; fails asking for `--cores` below 4). Individual container CPU caps may sum above 4 (calm browser one for each core it is pinned to, server `1.0`, overload `0.5`, office `0.5`, churn `0.3` each, driver `0.2`, overload host `0.1`) so bursts during joins do not starve a container.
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

- `config.json`: run settings and seed, and `runId`, the `mrig-…` name of the run
- `sessions.ndjson`: the looks at the ids of the one who stays, each person's look at its own id, and what the clients said about the connection of the one who stays. `--report` on a folder without it reads `events.ndjson` instead, which shows faults but no ids
- `acts.ndjson`: every join, leave, kill, cut, return, rest, reload, drain, and stop reason
- `samples.ndjson`: one snapshot after each 10 s pause plus the time one sample takes (load, free memory, free disk, server memory/CPU/files/threads/pid/restarts/panics, API rooms vs expected, joins/returns so far)
- `calm-minutes.ndjson`: per-minute calm-room frozen time, sound gone, disconnects, reconnects
- `report.md`: `PASS`/`FAIL`, all judged rows (eleven for our server, ten for others), rest table with memory per join, empty drain reading, resource needs, the memory of the browser container (first, highest, last, limit; it decides nothing), and the silent share of each way of the calm room
- **Connections** (our server only, from `logs/server.log`): fails on any signalling end in the calm or office rooms outside a rig window; churn and overload rooms are only counted, and other servers note under Needs that ends were not read. A reload in the calm room excuses only the participants of who reloads: by the own looks in `sessions.ndjson`, or, when no look names it, the one that joined during the reload if it was the only one that did. An end of a participant that neither places is `can-not-tell`.
- **Ended by the server** (any server, from `logs/ends.log` written by `ends.pl` in the server's network with `NET_RAW`): fails on a server-initiated end of a calm or office WebSocket outside a rig window when the client did not say it leaves, turns `can-not-tell` on missing packets (also over a connection that showed no upgrade), unknown lines/fields, an address that is not IPv4, `start-not-seen`/`end-not-seen`, missing `over`, or recorder exit, and omits the row on older folders without `logs/ends.log`. The three of the calm room share one address, so of their connections that were open before a reload, one may end in it: two or more that the server ends without the client's word fail, and one of several is `can-not-tell`. One opened during a reload belongs to it only when it is the only one of the three that was opened then. With more, an end of one by the server without the client's word is `can-not-tell`. When a client gives up by its own time limit, that is seen as "ended by the client", with the length of its silence. On a line with loss the client's word that it leaves can be missing; the server may then end the connection first, and it is counted as "wanted to stay", which is why it is a number in the overload room and no fail.
- **IPv6:** `ends.pl` does not follow it. A TCP packet of the port over IPv6 counts as a missed packet.
- **Evidence of a run** (a folder with `runId`): a missing `ends.log` is `can-not-tell`. So is one of another run, one that began listening after the run had started, or one that was over before the drain ended. Both logs have to hold what the plan expects: the first connections of the calm room, those opened before the start and at most 5 minutes before it, and for every office that started its people within 60 s. `ends.log` counts them by their port: three in the calm room, and as many in an office as it has people. In `server.log` each calm person needs a participant of their own that the looks at their own id name, and an office as many participants as it has people. A folder without `runId` is judged without these and without the rules above about who reloads.
- **Why a client left** is in `logs/clients/<part>.log`: what the load client of each office and churn room printed, with times and without tokens, at most 200,000 characters. A log that could not be kept is a `client-log-lost` line in `acts.ndjson` and changes no verdict.
- **Memory** (in addition to first-to-last and overall trend): in runs planned for 5 hours or more (not rehearsals), the trend of rest readings in the last 4 hours may be at most 4 MB (with at least 6 readings), and the detail names the highest reading across all samples with its minute.

## What it can not tell

- A new ICE connection inside the same session leaves the ids as they are and is not seen.
- A rehearsal cannot judge memory growth over hours; the Memory row prints `too short to tell`.
- Growth in the first hour is treated as warming up and is not judged as a leak.
- Memory, open files, and threads are judged at rests only, with one reading from each rest, so growth that exists under load and is given back in 90 quiet seconds is not seen.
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
- A browser container that was killed for memory is named as a fault of the rig, and `The run` is `can-not-tell`.
- Does not measure lip sync or multi-server comparison ratios (use `run/one.ts` and `compare/` for those).
