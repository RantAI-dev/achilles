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
- **Reading their state.** `scripts/spec.sh list`. Where each example is checked:
  `scripts/spec.sh trace <slug>`.

The template is `.agents/skills/spec/spec.md`. `scripts/spec.sh check` runs in the gate and fails
on a spec with an open question, with no example at an edge, or with an example no slice claims.
