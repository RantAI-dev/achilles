# Two servers side by side

`pairs.ts` runs a reference server and a candidate at the same moment, on the same steps, each with
its own network, three people and four of the eight cores. It says per step whether the candidate is
worse than the reference.

**A server gets one core.** The last of the four belongs to the server alone. The browsers, the page
server and the shaping share the other three, so a server that wants more CPU does not take it from
the browsers. What the table says holds for a server with one core. `--server-cores 2` gives both
servers two, for a session with more people. At least one core stays with the browsers.

## 1. Write a recipe

A recipe says how to start your server; `../recipes/README.md` has the fields. `../recipes/livekit.json`
is the reference. Put the commit or hash of your build in `name`, and try the recipe with
`stack/smoke.ts` first. When a server does not start in any try, the first line of the report says so.
That is not a pass, whatever the table shows.

## 2. Run quick mode

From `apps/web`, with the first lock. A quick run is one pair of the steps you name, about three
minutes for `rate400`.

```sh
flock -o ~/.cache/achilles-heavy.lock timeout -k 60 9m \
  bun rig/media/compare/pairs.ts --reference rig/media/recipes/livekit.json \
  --candidate ~/.cache/my-server/recipe.json --browser chrome --steps "rate400" --quick --out <folder>
```

**A quick run has no verdict.** One pair can not tell a difference from chance. It shows that the
candidate runs and where to look.

A session with a verdict has five pairs and two pairs of reference against reference (noise):
leave out `--quick`. All steps take about an hour. `--minutes 30` gives up steps from the end of
this order until the pairs fit, and says which: `rate400 rate600 jitter loss10 cut bunched tcponly`.
It never gives up pairs. `--pairs` and `--noise-pairs` change the counts.

A pair in which the instrument failed (a stalled page, wrong shaping) is void and is run again, at
most twice in a session. These reruns come on top of `--minutes`. A run that is stopped leaves the
report of the pairs it finished, and no container. Give `timeout` the `-k 60`, so that the containers
can be removed.

A server that takes too much CPU stalls the browsers of its own side, and then its bad runs are the
ones that are thrown away. So the report counts the tries of the main pairs in which only the
candidate's browsers, or only the reference's, had too little CPU: a stall, a throttled browser, an
encoder limited by the processor, a step of the audio clock, or pictures that were not painted. A try
in which neither side was alone in that, but whose sound devices paused unevenly (see below), counts
for the side that paused longer. When the candidate has 3 more than the reference, of one cause or of
both together, the session can not be told: no row reads `not worse`, and `worse` stays `worse`. What the
reference has more of one cause is not set off against the other. A session has at most seven such tries,
five pairs and two tries again.

## 3. Read the table

`report.md` and `values.json` are in the `--out` folder. The first line says browser, picture size
and number of people. The next line counts the rows: not worse, worse, open. An open row `can not be
told` or was `not measured`, and a session with one is not a pass. In `## Result` there is one row
per step, watched track and number:

- `reference`, `candidate`: the median over the pairs. `never` means the server did not deliver it at
  all, `not measured` means the instrument got no value. A pair that is `never` on both sides does not
  count, also among the noise pairs, because it can not tell the two servers apart; the row says how many
  there were, and with fewer than five others it `can not be told`.
- `difference`: candidate minus reference, median over the pairs.
- `range`: the smallest and the largest of these differences.
- `limit`: how much more the candidate may have. Fixed before the first run, in `../metrics/verdict.ts`.
- `noise`: the largest difference between two runs of the reference today.
- `outcome`: `not worse` (the median and four of five pairs are inside the limit; for lip sync all of
  them where the noise is above the limit), `worse` (the median
  is outside the limit and larger than the noise), `not measured` (no pair gave a value on both
  sides), or `can not be told` (everything else).
  When the session is not a pass, also because it was not finished, the heading of this column says so:
  `outcome (the session is not a pass)`.
  `not judged` is a number that is shown and has no limit: stretched sound on some steps, and the lip
  sync while `rate400` or `rate600` runs, for the streams of the shaped person as viewer or as sender.
- `lip sync after the slow step`: for those streams, the median of 20 s of the clean step after it,
  from when the picture is back on its top layer. `never` means the picture did not get back there, or
  so late that fewer than 20 s of the step were left, or that pictures or sound came in less than half
  of the window.

- `stretched sound`: how far the tones were from their 60 ms where the browser played them slower or
  faster than they were sent, because packets came late or in a bunch. Such tones are heard, so they are
  not in `sound gone`. A tone counts for at most 90 ms, what it lasts beyond that was held to fill a hole
  and is gone. So is the time of a tone that is missing between stretched ones. The row
  has the limit that `sound gone` has on the same step. On a step without one it is shown and `not judged`.
  The browser's own `insertedSamplesForDeceleration` and `removedSamplesForAcceleration` are recorded, but
  they are no source for this row. They count slow changes that leave no gap in the melody. Near a gap it is
  mostly filled-in sound that holds a tone longer, and the browser counts that as concealed.

Lines above the table that begin with `Loss not checked` name a step and direction in which too few
packets came to tell whether the set loss was there: chance alone could move it by more than 10
points. The pair counts, and its numbers for that step say less.

The lines under the count say what CPU each server used: seconds per minute of the run and the share
of its part (the cores it has for itself), as the median of the runs that count. A server that was
throttled in more than 5% of its periods, or used 90% or more of its part over a step, is named there
as being at its limit. That is a result about the server, and no run is void because of it.

How a row of lip sync is decided. One server measured twice can differ by more than the limit, so no
single pair decides:

- The limit is 40 ms and does not move with what a session shows.
- `not worse`: the median of five pairs and four of the five are inside the limit. Where the noise of the
  row is above the limit, or not known, all five are.
- `worse`: the median is above the limit and above the noise.
- Between the two, above the limit but no further than the reference from itself, it `can not be told`.
  That is an open row, counted in the second line of the report, and the session is not a pass.

`## Look at this` under the table lists the streams on the slow link whose lip sync during the rate
step is more than twice as far from zero as with the reference. It is a hint and no verdict.

`## Pauses of the sound device` says what was taken out of `sound gone`, per track and pair and summed per
server. A gap is taken out when the audio clock of the watching browser jumped by more than 5 ms near it and
the browser filled nothing in. A gap of more than ten times the jump stays gone. Nothing else counts as a
pause: a gap without a jump is gone. With jumps in more than a tenth of the seconds of a step its sound is
`not measured`. When the two sides of a pair differ in the time taken out by more than half the limit of
`sound gone`, on any track, the pair is void. `## Void pairs` says whose browsers paused longer, summed
over the tracks that differ so much, and the try counts for that side as one with too little CPU does.

**A wrong person fails the session.** Three pictures in a row, or five tones, of the same other person
prove that a viewer got the track of somebody else. One such case on the candidate's side, in any try
and also in a void one, puts `FAIL` into the first line, and the command ends with an exit code other
than 0. On the reference's side the first line says it too, and the session is no pass, because then
the rig or the reference is in doubt. Shorter readings are listed with their time and change nothing:
one bad reading of a picture in 256 passes for a good one, and three tones can fit by chance. Equal tones
in a row count as one, because a tone that the browser held to fill a hole sounds like them.

Below it: every single value, void pairs with side and reason, failed runs and wrong persons, load
and memory and the CPU of the browsers and of the server per pair, and the versions and hashes of
both servers. Read "void pairs" and "failures" even when the table looks good: a server that breaks
runs more often leaves fewer pairs.

The first step is 50 s of clean network. Its lip sync leaves out the first 10 s, in which the join
is still settling.

`## Allocator during jitter` says for each run of the pairs that count what the server's log tells about
its stream allocator for the person on the slow link: the state when the step began, and the seconds in
`DEFICIENT` during the step. The table is information: it changes no outcome, no limit and not which
pairs count. An empty field means that nothing is known, and is not zero. LiveKit writes a line only when
the state changes, so its log without a line means that the state never changed.

`## Did the server react to the slow line` sits before the tables of numbers and lists, for each
counted pair, side, received camera and rate step (`rate400`, `rate600`), whether the viewer saw a
smaller height or a pause while the sender kept painting, with the time from the start of the step.
It reads the viewer's inbound camera stats and what the sender painted (never the sender's outgoing
stats rows), and names missing rows, a step with gaps over 3 s in positive-height rows, a
resubscribed receiver, a picture already at the lowest layer height, or an unreached step instead of
calling them `no smaller picture, no pause`. If a side shows `no smaller picture, no pause` in every
run of a step, one sentence above the table notes that its other numbers for that step mean little.
With one packet per second a pause is not seen, and a sender that makes its own picture smaller
reads as `smaller`. The section is information only and changes no limit, no exit code, and voids
nothing.

## What the rig can not say

- **Not that two servers are equal.** `not worse` means it is not worse by more than the limit.
- **The second source of `sound gone` is a mark, not a check.** `sources disagree` next to the row means
  that near a gap more sound is gone than the browser says it filled in, by over 120 ms per gap. It
  changes no outcome: a server that drops sound and numbers its packets anew looks exactly like that, and
  only the melody sees it. `no second source` means that the browser has no such counters. Frozen time has
  no second source here.
- **Not every lost tone is `sound gone`.** Where the sound jumps ahead without a gap in time, and nothing
  near it was stretched, the melody is right again at once and nothing is counted.
- With fewer than five usable pairs no row is `not worse`, and without noise pairs none is `worse`.
- **Filled-in sound may be compared only within one browser.** Chrome sends its sound with
  redundancy and Firefox without, so their numbers do not stand next to each other.
- It speaks for the browser, picture size and number of people in the first line, and for nothing
  about large rooms, load over hours, Safari or phones.
- Lip sync values include what the browser and the instrument add. The first lines give that offset;
  it is not subtracted. The difference between two servers does not depend on it.
- Both stacks share one machine. A number without its load average says little, and two sessions on
  different days should not be compared row by row.
