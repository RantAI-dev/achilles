---
name: feature
description: Take one feature from an idea to a verified change that is merged, end to end - find out from the repository which step it is at, then run that step with its own skill, in order - spec, slice, orchestrate, verify, improve. Use when asked to build, ship or deliver a feature from start to finish, when it is unclear which step comes next, or to pick a feature up again after a break.
---

# Feature: from a spec to a verified change

Five steps. Each ends in something a script checks, and the next one starts from that output in a
fresh thread, not from this conversation.

| Step | Skill | Who has to be there | It is done when |
|---|---|---|---|
| 1. Align | `spec` | The person who wants the feature | `scripts/spec.sh check <slug>` passes and the owner merged the spec |
| 2. Slice | `slice` | Someone who knows the code, or a scout | `scripts/spec.sh ready <slug>` passes |
| 3. Build | `orchestrate` | Nobody | `scripts/check.sh` and `scripts/guard-diff.sh` pass, the review is clean, `scripts/spec.sh trace <slug> S<n> test` has nothing missing |
| 4. Verify, for a slice with `verify` examples or a change a user can see or call | `verify` | Nobody; a person reads the evidence | `scripts/verify.sh` passes, its evidence is with the pull request, `scripts/spec.sh trace <slug> S<n>` has nothing missing |
| 5. Improve | `improve` | The owner, for what is in their lane | `scripts/corrections.sh due` shows nothing from this feature |

**Who does each step** depends on `.agents/team`. `full`: read `team-full.md`. `lean`: read `team-lean.md`.
`none`: the person in the thread. Say at the end of a step whose turn is next.

Steps 3 and 4 repeat for each slice, one pull request each. Steps 1, 2 and 5 happen once.

A slice with no `verify` example and nothing a user can see or call needs no verifier. While
`scripts/verify.sh` exits 3 (not configured), the verifier stops and reports that. The pull request
then says `not configured, exits 3` and lists the slice's `verify` examples under "Not verified",
and the slice is done with them. Flows run in CI only once `verify.sh` is configured there.

## Where is this feature?

Ask the scripts. Do not read the spec, the backlog or old threads to find out. The one exception is
the spec's Slices table, to recognise the slice `Already in the product`.

```bash
scripts/spec.sh list             # every spec and its state
scripts/spec.sh ready <slug>     # the reason it cannot be built yet, if there is one
scripts/spec.sh trace <slug>     # which examples a test or a flow already names
scripts/backlog.sh ready         # when the project keeps a backlog
```

| You see | Do |
|---|---|
| No spec for it | Step 1, with the person in the thread. |
| `check` fails, or there are open questions | Step 1 is not finished. Ask the person; do not answer for them. |
| "not on main yet" | Wait. Tell the owner which pull request holds the spec. |
| "has no slices", and the feature is already in the product (ask the owner or a scout) | Nothing. The spec is a complete record. Step 2 only when a row of "Not built yet" is to be built. |
| "has no slices", and the feature is new | Step 2. |
| `ready` passes, and a slice whose dependencies are merged has `test` examples MISSING (`trace <slug> S<n> test`), or has no `test` example and no pull request yet | Step 3 for that slice. Never for `Already in the product`: it is built. |
| No `test` example of a built slice is missing, and its `verify` examples are MISSING or its commit has no evidence | Step 4 for that slice: missing `verify` examples are the verifier's. |
| Every slice merged | Step 5. Tell the owner: "Released" is theirs to say, after they have used it. |

## Rules that hold across the steps

- **A new thread for each step and for each slice.** Carry files, not conversation: the spec, the
  slice id, the handoff. A builder that saw the interview builds what was said, not what was
  written down.
- **No step is skipped.** Nothing is built without `ready`. Once `scripts/verify.sh` is
  configured and runs in CI, nothing merges without it passing.
- **The builder does not verify, and the verifier does not fix.** The author's context never
  judges the author's work.
- **Going back is normal.** A builder meets a case the spec does not answer: it stops, and the
  answer goes into the spec as a new example in its own pull request. A verifier finds behaviour
  nobody foresaw: the same. Nobody fills the gap with a guess. A plain defect is not a gap: a
  crash, a stack trace shown to a user or lost data is fixed where it is found, with a test.
- **Every correction is logged** (`scripts/corrections.sh add`), in whichever step it happens.
  A finding about security, access or cost is not: the `improve` skill says where it goes.
- **The lanes decide who says yes.** A spec, any other protected path and anything in
  `.agents/risky-paths` wait for the owner. The rest merges on green.

## Smaller than a feature

A spec is for something with more than one example of done. For less, skip steps 1 and 2:

| The work is | Do |
|---|---|
| A bug | `orchestrate`, failing test first, `scripts/red-green.sh` for the proof, then `verify` if a user could see it. Log it with `scripts/corrections.sh add`, unless it is about security, access or cost: that goes only to the maintainer. |
| A change under about 50 lines with one obvious outcome | `orchestrate`, route one. The outcome is one sentence in the pull request. |
| A refactor with no change in behaviour | `adopt-guidelines`, steps 7 and 8. |

## What the owner hears

The spec is ready to approve. The cut is ready to approve. An owner-lane pull request is waiting,
with its evidence. Something broke in verification that the spec did not foresee. Nothing else:
the rest is in the pull requests.
