# The full team: product, design, engineering and QA are different people

The five steps are the ones in `SKILL.md`. This page says who holds each, and what they hand over.
A handover is a merged file, never a conversation.

| Step | Who leads | What they do with their agent | Who must approve | It is handed over when |
|---|---|---|---|---|
| 1a. Problem and rules | Product | `spec`, up to the examples. Says whether the screens are an existing pattern or a new flow | - | The draft pull request is open |
| 1b. Design | Design | A new flow: two or three prototypes, one is chosen, and an image of each state goes in `docs/specs/<slug>/`. An existing pattern: names the screen it is like | Design | The Design section is filled in |
| 1c. Edges | QA, engineering | QA adds the cases that break it and writes "Must be true" on the map. Engineering says what is expensive or impossible | QA, and product or engineering | The spec is merged |
| 2. Slice | Engineering | `slice` | Engineering | `scripts/spec.sh ready <slug>` passes |
| 3. Build | Engineering | `orchestrate`, one slice at a time. The screen is built to the images, from the parts in the UI kit | The lanes | The slice's gate is green |
| 4. Verify | QA | `verify`. Tries to break it, and decides which breaks are bugs | QA reads the evidence; design compares the captures with the images | `scripts/spec.sh trace <slug> S<n>` has nothing missing |
| Release | Product | Uses it, and says "released" | Product | - |
| 5. Improve | Whoever corrected something | `improve` | Engineering | `scripts/corrections.sh due` is empty |

- **1a, 1b and 1c happen in one pull request**, side by side, not one after the other. Engineering and
  QA read the draft on its first day: a rule that cannot be built is cheap to change then.
- **An existing pattern skips the images.** Design approves the word "existing", not a picture.
- **A design that turns out wrong during the build goes back to the spec**, as a new image in its own pull
  request. Nobody adjusts a screen by message.
- **Design owns the UI kit.** A part that is missing is added there with design's approval, not in the
  feature.
