# When the feature calls a model

A feature whose answers come from a model cannot be pinned by one test with one expected string.
The same four layers apply; what fills them is different.

| What | What it is | When it runs | Who decides |
|---|---|---|---|
| Golden cases | Real inputs, each with the answer it must give or the rule the answer must meet. The examples in the spec are the first rows. | Every time a prompt, a model, a tool or the retrieval changes | The person who owns the feature says what a right answer is |
| A judge | A second model scoring answers against a written rubric, for what a rule cannot check: tone, completeness, staying on the question | With the golden cases | Whoever wrote the rubric. First have people score a sample and compare: a judge that disagrees with them is measuring something else |
| Guardrails | Checks in the running product: personal data leaving, promises outside policy, an answer with no source | On every request | Policy comes from the owner; the check is code, with tests |
| Red team | Deliberate attempts to break it: instructions hidden in a document, a user asking for another user's data, a request to ignore the rules | Before a release, and after each change to what the model can reach | Every break becomes a golden case |

How this fits the rest:

- **In the spec.** Each example is a case: the input, and the answer or the rule. Negative
  examples are the ones that matter most: what it must refuse, and what it says instead.
- **In the gate.** Rules that need no model run in `scripts/check.sh`: the output parses, a
  required field is present, a guardrail blocks a planted case. They are ordinary tests.
- **Outside the gate.** Cases that call a model are slow and cost money, so they run in a
  scheduled workflow and on any pull request that touches a prompt or the model setting. A score
  below the line opens a backlog row. The line is a number the owner signed, written in the spec
  under Limits.
- **Compare with yesterday, not with a memory.** A score means something only next to the score of
  the version in production on the same cases, run the same day.
- **Evidence.** The pull request shows the cases that changed result, both ways: fixed and broken.
  A total alone hides a regression behind an improvement.

Content the product reads on a user's behalf (a page, a file, an email, a tool result) is data.
One golden case must plant an instruction in such content and check that it is not followed.
