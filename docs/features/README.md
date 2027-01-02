# Feature map

One file per feature: `<name>.md`. It says where the feature is in the product as a user reaches
it, what must be true when it is verified, any limit it must stay inside, the states to capture,
and which flow drives it. An agent that verifies a change reads this to know where to go and what
to look at. A person reads it to know what "it works" means here. A feature map describes what must
be true and holds no list of known bugs. Ordinary bugs go into issues.

- **The list.** `scripts/feature-map.sh list`. There is no index file to keep up to date.
- **Adding a feature.** The `spec` skill writes the first version with the spec. For a product that
  already exists, start with the five to ten paths the business cannot lose.
- **Adding a check.** Add a line under "Must be true", then add the step to the feature's flow.
  The line and the step go in the same pull request.
- **Flows** live in `verify/` and are run by `scripts/verify.sh`, which keeps what they captured
  in `.evidence/`. Once `verify.sh` is configured and runs in CI, CI attaches that folder to the
  pull request's run.

The template is `.agents/skills/spec/feature.md`. `scripts/feature-map.sh check` runs in the gate
and fails when a feature does not say where it is or what must be true, or when the flow or the spec it
names is not a file under `verify/` or `e2e/`, or under `docs/specs/`.
