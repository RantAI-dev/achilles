<!-- Nobody is expected to read the diff. This page is what a person reads instead. Fill every
     section; write "none" rather than deleting one. -->

## Intent

<!-- What a user or caller can do now that they could not before. Link the plan or ticket.
     For a slice of a spec: docs/specs/<slug>.md, S<n>, and the examples it claims (E1 E2). -->

## Behaviour that changed

<!-- In plain sentences, as someone using the product would see it. Not a list of files. -->

## Evidence

- `scripts/check.sh`: <!-- paste its last line -->
- `scripts/merge-lane.sh`: <!-- paste its output -->
- Acceptance tests written before the build: <!-- paths -->
- Proof for this kind of change: <!-- logic or data: the test that failed before and passes now.
  Visual: before and after captures. Server only: the test plus a short runtime transcript. -->
- `scripts/spec.sh trace <slug> S<n>`: <!-- paste its last line, or "no spec: <why>" -->
- `scripts/red-green.sh`: <!-- paste its last line: the tests were red before this change and are
  green now. Needed for a bug fix and for acceptance tests. -->
- `scripts/verify.sh`: <!-- not configured yet, exits 3: write that until it is set up. Then paste its
  last line. Once it runs in CI, the evidence folder (recordings, captures of each state,
  transcripts) is an artifact of this pull request's CI run. Say which file shows what. -->
- For a person to look at: <!-- each example marked "person", and the capture that shows it -->
- First-pass review: <!-- reviewer model, verdict, findings fixed or dismissed with the reason. Only
  findings that may be public, with their outcome. One about security, access or cost goes to the
  maintainer and not here. -->

## Not verified

<!-- Everything that was not run or could not be confirmed. -->

## If it goes wrong

<!-- How to turn it off or roll it back, in one command or one flag. -->

## Who did the work

<!-- Lead model, worker model, harness. -->
