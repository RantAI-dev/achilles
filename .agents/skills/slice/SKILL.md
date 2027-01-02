---
name: slice
description: Cut an approved spec into small slices that each go through every layer and can be checked on their own - put the thinnest end-to-end path first, give every example of done to the slice that makes it true, and write the slices into the spec and into BACKLOG.md when the project has one. Use after a spec is approved, or when asked to break a feature, a spec or a PRD into tickets, tasks or issues.
---

# Slice

One big prompt gives a long session and a diff nobody can check. A slice is small enough that a
fresh worker can build it in one session and a script can say whether it is done. You cut; you do
not build.

## 1. Start from the spec

A spec written for a feature that already exists, with no slices, is a complete record. Do not
slice it until a row of "Not built yet" is to be built.

```bash
scripts/spec.sh check <slug>       # stop here if it fails: the spec is not finished
scripts/spec.sh examples <slug>
```

Then read "## Not built yet" in the spec; `examples` does not print those rows. A row that this
work will build moves to "Examples of done" first, in the spec's own pull request, so that a slice
claims it and a test covers it like any other row:

1. The P row becomes an E row with the next unused E id. The P id is not used again.
2. A new slice claims the new E row.
3. If the Slices table was empty, its first slice is `Already in the product`, and it claims every
   E row that is true today.

`Already in the product` is a record, not work: it gets no ticket, no backlog row and no worker.
A row that stays under "Not built yet" is built by nobody.

Do not read the codebase to find where the feature goes. Send a scout
(`../orchestrate/scout-brief.md`): "Which modules does <feature> pass through, from the screen or
the endpoint down to storage, and which of them do other features share?"

## 2. Cut along what a user can do

A slice is one path a user can walk from start to finish once it merges. It changes whatever that
path needs, in every layer: screen, endpoint, logic, data.

| Cut | Why |
|---|---|
| Wrong: "the tables", then "the API", then "the screen" | Nothing can be shown working until the last one merges, and each was built against a guess about the next. |
| Right: "type, leave, come back and find the text", then "send and see the draft cleared" | Each can be run, looked at and checked when it merges. |

- **The first slice is the thinnest path through every layer.** It can be plain. It proves the
  parts connect, and it sets the pattern that every later slice and every later agent copies, so it
  is the one to get right.
- **Each later slice adds one behaviour** to a path that already works.
- **A schema, a migration or a shared contract is not a slice.** It belongs to the first slice
  that needs it.
- **Clearing the way comes first.** If the code must be reshaped before the feature fits, that is
  a slice of its own with no behaviour change, built before the others. It claims no example, so
  it is not in this table: put it on the backlog as a refactor, and make S1 depend on its merge.
- **The riskiest slice goes early**: a new integration, a limit that may not be reachable.

## 3. Size

Make as few slices as fit. Each one costs a build, a review and a verification of its own. Start with
one slice for the whole spec, and cut it only for one of these reasons:

- It would be more than about 400 changed lines (`scripts/merge-lane.sh` sends 600 to the owner for
  size alone), or more than one worker session.
- It holds two things a user can do, and the first is of use without the second.
- One part is a risk to settle early, or can be built beside the rest in different files.

Count lines, not examples: ten refusals of one command are one behaviour and one slice.
`scripts/spec.sh check` prints a note about a slice with one or two examples.

## 4. Give every example to a slice

Each example goes to the slice that makes it true. Boundary and negative examples go with the
behaviour they bound, not into a later slice: an edge left for later is an edge nobody builds. A limit
and two at the same moment are edges too, not a slice each. A
`person` example goes to the slice where the thing first becomes visible. There is no "tests"
slice, no "hardening" slice and no "clean-up" slice. One exception, when `.agents/team` says `lean`
and the feature has a screen: the last slice is `Polish: <what the user notices>`. The designer builds
it, and it claims the `person` examples. No rule and no edge waits for it. A table with
`Already in the product` needs a Polish slice only when a new row is checked by `person`.

## 5. Write them down

Fill the Slices table at the end of the spec. "Depends on" names the slices that must merge first.
Slices that do not depend on each other and touch different files can be built side by side.

```
| S1 | Type, leave, come back and find the text | E1 E2 | - |
| S2 | Send and see the draft cleared | E3 E4 | S1 |
```

Then `scripts/spec.sh check <slug>`. It fails when an example has no slice, when a slice has no
example, or when a slice depends on one that does not exist.

If the project keeps a `BACKLOG.md` (`scripts/backlog.sh file`), add one row per slice with the
status Todo (none for `Already in the product`), in the columns the file already has: a new id in the project's scheme, the slice's
sentence as the title, and `spec: <slug> S1` in the row, so the desk and the lead can find the
examples with `scripts/spec.sh examples <slug> S1`. With no backlog file, the table is the list.

## 6. Hand over

Open a pull request with the spec's Slices table and the backlog rows. It is in the owner lane,
because the spec is protected: the owner approves the cut as they approved the spec. After the
merge `scripts/spec.sh ready <slug>` passes, and each slice except `Already in the product` is
built in a fresh thread with the `orchestrate` skill, in the order of the table.

## Never

- Start building. The builder is a thread that has not seen this conversation.
- Cut by layer, by file or by team.
- Leave an example without a slice, or add a slice to make the table look complete.
