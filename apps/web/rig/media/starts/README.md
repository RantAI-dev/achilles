# Repeated starts

What a server makes of a share on a shaped link, how long it takes until the share is sharp, and what a
person hears who joins on a 400 kbit/s link. It measures. There are no limits and no verdict.

## Commands

From `apps/web`, with the first lock. Three people are in the room, all with camera (640x360) and
microphone: `ana`, whose link is shaped and whose numbers these are, `ben` and `cleo`.

```sh
flock -o ~/.cache/achilles-heavy.lock timeout -k 30 10m \
  bun rig/media/starts/starts.ts --recipe rig/media/recipes/livekit.json --browser chrome \
  --what share --shape jitter40 --starts 10 --out <folder>
```

| Option | Values |
|---|---|
| `--what` | `share`: ben starts and stops a share with sound. `join`: ana leaves and joins again |
| `--shape` | a step name: `clean`, `jitter40`, `bunched40`, `rate400` and the others of `../stack/shape.ts` |
| `--browser` | `chrome` or `firefox`, the browser of ana. Ben and cleo always run Chrome |
| `--starts` | how many, 10 by default |
| `--recipe` | the server, as in `../recipes/README.md`. A second server takes the same command |

`jitter40` delays 80 ms with a spread of 40 and drops 1%, and packets overtake each other. `bunched40`
has about the same delay and spread with the order kept. The shape is on ana's link in both directions,
from 10 s before the first start to the end.

The folder gets `table.txt`, `result.json`, `events.ndjson` and the logs.

## share

The shared screen is a page of text in 1920x1080 at 15 pictures a second, still for 5 s at a time, with
the client's own defaults for a screen share. In it lies a patch of black and white stripes 2 px wide.
Each share is watched for 20 s from its first picture, then stopped, with 5 s until the next.

| Column | Meaning |
|---|---|
| first pic s, sharp s | from the command to publish until the first picture, and until the first sharp one |
| not sharp s, frozen s | of the 20 s from the first picture. Frozen: gaps over 500 ms between new pictures |
| began, deficient, after s, for s | from the server's log: the allocator's state at the command, whether it turned `DEFICIENT`, how long after the command, and for how long up to the end of the watching (`+`: still so) |

**Sharp** is full width (1920) and at least 80% of the contrast the stripes have in the control run
(`--shape clean`), read from the decoded picture without scaling. The constant is in `shareNumbers.ts`.
Every run prints the median contrast of its full width pictures.

`> 20 s` means it did not happen while watched. LiveKit writes a line about the allocator only when the
state changes. So each run ends with a share on a link of 400 kbit/s for 25 s, which has to bring one.
With that line in the log, `no` means the state did not change. `not logged` means that not even the
squeezed link brought a line about the viewer, and then nothing is known about the starts.
Starts that began in `DEFICIENT` are summed up apart. Without any picture all four times of a share read
as their worst value, also "not sharp", so that a missing picture can not make a median better.

## join

Ana leaves, waits 5 s, joins, publishes camera and microphone, and stays until 20 s after the later of
the two first sounds. All times count from the command to join. For ben and for cleo: the first sound
(a tone of 30 ms on their track), the first picture, and for 0 to 5, 5 to 10 and 10 to 20 s after that
first sound the share of filled-in sound (concealed minus silent samples) and the longest gap in the
melody. Stretched sound is heard and is no part of a gap, as in `../compare/README.md`.
`dropped up/down` are the packets the shaped queue dropped during this join.

## Void starts

Each start is judged on its own, with `../metrics/validity.ts`: a throttled browser, a stalled page, a
sender that did not paint, or a sender that began to paint more than 500 ms after the command. Packets
that went around the shaping void all starts. A join or a publish that fails is a result (`FAILED`), not
a void start.

A server that takes too much of the CPU slows this machine, its worst starts are the ones voided, and the
medians of the rest look better. So the table says how many of the driven starts were void for load, and
with more than 2 of 7 of them that the medians are not to be used.

A start whose command failed is counted, and what it never reached, a connection, a sound or a picture, is
"never", the worst value.

## What it can not tell

- Stripes of 2 px are not real text. A picture can be called sharp and be hard to read, or the reverse.
- One shape per link and call. The two directions have the same one.
- Ana joins with `adaptiveStream` off, so the size of her video element does not choose the layer. Our
  product has it on.
- The sender is always Chrome. The shared screen is a canvas marked as detailed content, not a captured
  screen.
- The 80% comes from a control run with Chrome watching. Look at the contrast a Firefox control prints
  before comparing its sharp times.
- The first share of a call is slower than the later ones, on a clean link too: the sender's own
  estimate of its upload is still climbing, and it sends the large layer late.
- A difference of a few hundred milliseconds between two runs on a busy machine is noise: the load stands
  next to every start.
