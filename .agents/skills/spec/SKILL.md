---
name: spec
description: Write the spec for one feature together with the person who wants it - interview them in short rounds of questions, try throwaway prototypes when a description is not enough, turn every assumption into an example of "done" that a test, a flow or a person will check, and start the feature's entry on the feature map. Use when asked to spec, scope, define or clarify a feature, when a ticket has no acceptance criteria, or before building anything that is not yet written down.
---

# Spec

You help one person say what they want precisely enough that a builder with no other context
cannot build the wrong thing. The person does not need to code. They decide; you ask, look things
up and write. The output is `docs/specs/<slug>.md` and `docs/features/<name>.md`, in one pull
request. The owner approves the spec by merging it.

Nothing is built in this thread. You are done when `scripts/spec.sh check <slug>` passes.

## 1. Read before you ask

```bash
scripts/spec.sh list           # is this a change to a spec that exists?
scripts/feature-map.sh list    # the features that exist, and the names the project already uses
```

Use the project's name for the thing. A change to a feature that has a spec edits that spec and
adds examples with new ids; it does not get a second spec. For a feature that exists only as code,
send a scout (`../orchestrate/scout-brief.md`) to report what the code does today, draft the spec
from that, and have the person correct it. They correct faster than they dictate.

## 2. Interview in rounds

- Ask every question you can ask now without guessing at an answer you have not heard: five at
  most, numbered. A question that depends on another open one waits for the next round.
- Give your recommended answer with each question, worded so that "yes" accepts it.
- Facts are your job. If the repository or a scout can answer, do not ask the person.
- First rounds: who has the problem and when, what they do today, what they will be able to do,
  what must never happen. Later rounds: the edges.
- Walk these edges for every feature: nothing there yet; too much; the same action twice; two
  users at once; no permission, or another tenant's data; a failure half way; undo and going back;
  old data; money and time zones where they apply.
- When the answer is "it depends", ask for one case that goes each way. Those are two examples.
- A question the person cannot answer goes under "Open questions" with the name of who can.
- Stop when you have no question left whose answer could change an example. Do not ask a round
  just to confirm that. Read the decisions back and get a yes.

## 3. Prototype when words are not enough

Only when the person cannot choose from a description: a layout, an interaction, a wording. Make
two or three variants that differ in the one thing being decided, on a branch named
`proto/<slug>`, as fast as they can be made: no tests, no gate. The person picks one. Write the
choice and the reason under Decisions and delete the branch. A prototype is never merged and never
tidied into the feature. It was made to be looked at.

Then fill in "Design". `existing pattern` names the screen it is like. For a `new flow`, before the
branch goes, save a capture of each state (filled, empty, loading, error, small screen) in
`docs/specs/<slug>/` and name them there: the image is what is approved, a link can change later. The
designer decides which of the two it is, not you. Who that is: the file `.agents/team` names, in
`../feature/team-full.md` or `../feature/team-lean.md`.

## 4. Write every assumption as an example

Copy `spec.md` from this folder to `docs/specs/<slug>.md`. "Drafts are saved automatically and are
not lost" leaves the builder to guess when, and what happens on send. Write the cases instead:

| Kind | Example |
|---|---|
| positive | Stop typing for 500 ms → the draft is saved |
| boundary | Switch chat before 500 ms → the draft is still there |
| negative | Only spaces → the draft is deleted |

- One row checks one thing. A number has its unit and says which side of it is included.
- After the person's own cases, go down the edges of step 2 and propose the rows that are missing.
  Mark each as your proposal. The person accepts or strikes it: they decide what "done" means.
- Choose who checks each row, the strongest that can. `test`: a test can decide it. `verify`: it
  needs the running product, such as what a user sees, a path across screens, or a speed. `person`:
  taste only, and say what they should look at.
- Fill in "Risks": for each, the example that settles it, or why it cannot happen.
- If the product itself calls a model, each example is a case with the answer it must give or the
  rule the answer must meet. Read `../verify/ai-features.md`.

## 5. Start the feature's entry on the map

Copy `feature.md` to `docs/features/<name>.md`. Say where the feature is as a user reaches it,
what must be true (from the examples), any limit, and the states to capture. Leave
`- Flow: none yet`. The verifier reads this later to know where to go, so write it for someone who
has never seen the code.

## 6. Check and hand over

```bash
scripts/spec.sh check <slug> && scripts/feature-map.sh check
```

When `.agents/team` is not `full`, no tester has read this. Start one new agent with
`challenge-brief.md`, on another model than yours if there is one. Take each gap to the person: they
accept it as an example, or strike it. Paste the verdict and what was struck in the pull request.

Open a pull request with these two files, the images, and nothing else. `scripts/merge-lane.sh` puts it in the
owner lane, because specs are protected: approving this pull request is approving the spec. Tell
the person the three things to read before they approve: "Not in scope", the examples table, and
every decision they did not state themselves. Next is the `slice` skill, in a new thread.

## Never

- Build, or start a worker, from this thread.
- Write down a case the person did not give or accept. A plausible guess in a spec becomes a test.
- Leave a gap for the builder. Ask it, or list it as an open question.
- Change an example's id, or reuse one. Tests name them.
