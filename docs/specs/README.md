# Specs

One file per feature: `<slug>.md`. A spec says who has the problem, what is in scope and what is
not, and gives examples of "done". Each example is one situation and what must then be true, and
each is checked by a test, by a flow in the running product, or by a person.

- **Writing one.** Tell your agent "load the spec skill". It interviews you, proposes the examples
  you did not think of, and writes the file. You do not need to code.
- **Approving one.** A spec is approved when its pull request is merged. The file is a protected
  path, so nobody changes it afterwards without the owner. Read three things before you approve:
  "Not in scope", the examples table, and every decision you did not state yourself.
- **Its design.** The spec says whether the screens follow an existing pattern or are a new flow. A new
  flow has its approved images in `<slug>/` beside the spec. Who approves what: `.agents/team`.
- **Changing one.** In its own pull request. Add examples with new ids; an id is never reused,
  because tests name it.
- **Not built yet.** Rules that are agreed and not in the product yet stand in their own table with
  ids P1, P2, and nothing there is checked. When a slice will build one, it moves to "Examples of
  done" with the next unused E id, in the spec's own pull request. A P id is never used again. In a
  spec for a feature that existed before its spec, "Examples of done" states what it does today,
  apart from rows that a slice other than `Already in the product` is still building.
- **A feature that exists already.** Its spec with no slices is a complete record, and nothing is
  sliced or built from it. Slicing starts only when a row of "Not built yet" is to be built.
- **What stays out.** The repository is public, so no spec describes a finding about security,
  access or cost. A neutral target under "Not built yet" is allowed.
- **Reading their state.** `scripts/spec.sh list`. Where each example is checked:
  `scripts/spec.sh trace <slug>`.

The template is `.agents/skills/spec/spec.md`. `scripts/spec.sh check` runs in the gate and fails
on a spec with an open question or without a positive and a negative example. Once the spec is
sliced, it also fails on an example that no slice claims.
