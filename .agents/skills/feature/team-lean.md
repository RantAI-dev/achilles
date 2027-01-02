# The lean team: product codes, design builds the front end, agents test, a person checks the checking

The five steps are the ones in `SKILL.md`. This page says who holds each. Three roles: the **maker**
(product and engineering in one person), the **designer** (design and front end in one person), and the
**checker**, who holds the quality of the checking. Scripts and agents that did not do the work test every
slice that has something to see or call in the running product. There is no QA phase at the end and there are no written test cases to
repeat by hand: the examples of the spec are the cases. Tests run them on every pull request, and flows do
too once `scripts/verify.sh` is configured and runs in CI.
Whether it is the right feature stays with people.

| Step | Who leads | What they do with their agent | Who says yes | Done when |
|---|---|---|---|---|
| 1. Align | Maker | `spec`, with its Risks table | - | `scripts/spec.sh check` passes |
| 1, challenge | A new agent | `../spec/challenge-brief.md`. The maker takes or strikes each gap | The designer reads and approves the spec | The spec is merged |
| 1, for a new flow | Designer | Prototypes first, from the real UI kit. The chosen one's captures go in `docs/specs/<slug>/` | Designer | The images are in the same pull request |
| 2. Slice | Maker | `slice`. The last slice is `Polish: …` and claims the `person` examples | Designer | `scripts/spec.sh ready <slug>` passes |
| 3. Build | Maker | `orchestrate`. Service, rules, tests, and a plain screen from the UI kit's own parts | The lanes | The gate is green, and both reviews: `review-brief.md` and `risk-brief.md` |
| 4. Verify, each slice with `verify` examples or a change a user can see or call | A new agent | `verify`: the flows, then the attempt to break it | - | `scripts/spec.sh trace <slug> S<n>` has nothing missing |
| 3, the polish slice | Designer | Layout, words, empty, loading and error states, small screens, keyboard | Designer | The rules below |
| Every week | Checker | Takes three merged pull requests by chance and looks whether the evidence shows what it claims | - | Each miss is logged |
| Every night | A new agent | Tries to break the newest build, as step 5 of `verify` says, across the whole product | - | What broke is a bug on the board. A finding about security, access or cost goes only to the maintainer |
| Release | Maker | Our own server first, then one customer, then everyone | **The owner**, at each of the three | Nothing that blocks is open |
| 5. Improve | Whoever corrected something | `improve` | Another person than the author | `scripts/corrections.sh due` is empty |

- **The maker never approves their own spec.** One person who misreads the need writes the same mistake
  into the spec, the code and the tests. The designer reads three things: the problem, "Not in scope" and
  the examples. That is ten minutes, and it is the only human check before the end.
- **An agent is generous with work that an agent made.** That is why the verifier is a new thread that never
  sees the diff, and why the checker looks at the evidence and not only at the word "verified". A check that
  passed over something wrong is a bug in the check, and is put right first.
- **A bug that got through was missed by a check.** It becomes a test or a step in a flow, and is logged with
  `scripts/corrections.sh add`, so the same kind is caught by a script the second time. Not so a finding
  about security, access or cost: it goes only to the maintainer, never onto the board or into corrections.
- **A slice needs the verifier** when it has `verify` examples or changes what a user can see or call. While
  `verify.sh` exits 3 (not configured), the maker hands over `not configured, exits 3` in the pull request,
  with the slice's `verify` examples under "Not verified".
- **We use it before a customer does.** A feature whose slices are all merged is In Acceptance: it runs on our own
  server, and the checker and the owner use it for real work. A customer's server is not ours, so a bad version
  cannot be taken back in minutes. That is what the three steps of a release are for.
- **Auth, money, tenancy, deletes and migrations wait for a person.** They are the owner lane: the owner reads the
  evidence before the merge (`.agents/risky-paths`).
- **Not there yet:** the nightly agent and our own server. Until they are, a release says so under "Not verified".
- **A feature that was in the product before its spec** has the slice `Already in the product`. It gets a
  `Polish: …` slice only when a new row is checked by `person`.
- **A new flow is designed before it is built.** Changing the path after the build is a rebuild, and
  polish cannot repair it. For an existing pattern the maker starts at once.
- **The plain screen has no styling of its own.** Only the UI kit's parts. If one is missing, the designer
  adds it to the kit, or approves the maker's.
- **The polish slice changes no rule and no API.** Prove it:
  `scripts/guard-diff.sh <base> --scope '^(web/src|verify|docs/features)/'`, with the paths of this project.
  The service's tests pass unchanged. A rule that is wrong goes back to the spec.
- **The same polish three times is a missing part.** Put it in the UI kit, so the next plain screen has it.
