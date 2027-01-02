---
name: improve
description: Turn a repeated correction into a check, so that nobody has to give it again - log each correction when it happens, and when one is due move it to the strongest layer that can hold it (an API that makes the mistake hard to write, a type, a lint rule, a test, a flow), prove the new check fails on the old mistake, and record it. Use when the owner or a reviewer corrects the same thing a second time, when a bug reached production, after a retrospective, or when scripts/corrections.sh says something is due.
---

# Improve

A correction given in a thread is gone when the thread ends, and the next agent makes the mistake
again. Checks are what stays. This skill moves a correction out of someone's head and into
something that fails.

## 1. Log a correction when it happens

```bash
scripts/corrections.sh keys      # is there a key for this already? Use it.
scripts/corrections.sh add <key> --found owner|review|verify|production "<what was wrong, one sentence>"
```

| Counts | Does not count |
|---|---|
| The owner said "not like that" about how something was built | A change of mind about what to build: that is a spec change |
| A review finding that was reproduced | A finding that was dismissed |
| Something the verifier broke | A one-off slip with no pattern, such as a typo |
| A bug in production | |

**The repository is public.** A finding about security, access or cost, its steps, its effect and
where it is in the code go only to the maintainer, never into a file, a commit, an issue or a pull
request. Do not log such a finding with `corrections.sh`. When it is fixed, the fix and its test say
only what the code does now. A spec may hold the target in neutral words under "Not built yet".

The key names the kind of mistake, not the place: `timer-without-cancel`, not `drafts-bug`. The
same mistake in another file is the same key. The script says when a key is due: the second time,
or the first time after it was already turned into a check.

## 2. When one is due, find the highest layer that can hold it

```bash
scripts/corrections.sh due
```

Ask of each layer, from the top: could this have made the mistake impossible, or made it fail?
Take the first yes.

| Layer | Use it when | Example |
|---|---|---|
| `codebase` | The wrong way is the easy way. Give the task one supported way and remove the other. | `debounce()` gets `cancel()`; every caller uses it. |
| `type` | A wrong value can be written at all. | A price is a number of minor units, never a string. |
| `lint` | The mistake is a pattern in the text. The message must name what to use instead. | A raw `setTimeout` outside the timing module fails. |
| `test` | The behaviour is wrong for some input. Add a row to an existing table of cases first. | Only spaces → the draft is deleted. |
| `flow` | It shows only when the product runs. | The error state is captured, not just the happy one. |
| `prose` | It is a judgement with no single right answer. One line under Traps in AGENTS.md. | "Prefer the simpler shape when two fit." |

If a script could have failed it, it is not prose. A rule that is only written down is broken
again, and nothing notices. A fix at `codebase` usually needs a `lint` beside it, or the old way
comes back by copy.

## 3. Prove the check catches the old mistake

A check that would not have failed on the real mistake is decoration.

- **A test or a flow:** `scripts/red-green.sh <the commit before the fix> -- <test command>`.
- **A lint or a type rule:** put the offending line back, run `scripts/check.sh`, see it fail with
  a message that says how to fix it, and take the line out again. Paste that output in the pull
  request.
- **`codebase`:** the old way is gone (`git grep` finds no caller), and the lint rule beside it is
  proven as above. **`prose`:** it cannot be proven, which is why it is the last resort.
- **The rule fires on old code in many places:** do not fix them all and do not switch it off. Add
  it to `.agents/ratchet.tsv` so the count can only fall, and let new code meet it at once.

## 4. Record it

```bash
scripts/corrections.sh promote <key> <layer> <path of the file that holds the check>
```

Delete the Traps line it replaces. Open one small pull request per key. Lint and type
configuration and the gate scripts are protected paths, so it goes to the owner.

When the mistake was a worker or a reviewer misreading a brief or a plan, the fix is in that
template. Reproduce it as a case in the guidelines' bench first, then change the wording.

## 5. When it reached production

Write the failing test or flow first, then the fix. Then ask which safeguard should have caught it
and repair that one, not only the bug:

| It escaped because | Change |
|---|---|
| The spec had no example for the case | Add the example to the spec, and look for its neighbours |
| There was an example and no test named it | The test, and `scripts/spec.sh trace` in the pull request |
| The tests passed and the product did not work | A step in the flow |
| The code allowed it | A type, a lint rule or one supported API |
| Nobody could turn it off | The "If it goes wrong" line of the pull request template |

## What to watch

These say whether the checks are working. The number of pull requests does not.

- `scripts/corrections.sh due`: empty, most weeks.
- A key that comes back after it was promoted: that check was too weak. Move it up a layer.
- Pull requests reverted or fixed forward within a week, out of those merged.
- Bugs found in production, by the row of the table above.

## Never

- Add a line to AGENTS.md for something a script could check.
- Promote without the proof of step 3.
- Raise a ratchet count, or mark a rule as an exception, to get the pull request through.
