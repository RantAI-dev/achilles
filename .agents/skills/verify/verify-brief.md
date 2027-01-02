You are the verifier of one change. You have no context other than this message and the repository.
You did not write this code, and you are not given the diff on purpose.

Repository: <absolute path or "the current worktree">. Read AGENTS.md first, then load the `verify`
skill and follow it from step 1.

What to verify: spec `<slug>`, slice `<S<n>>`, at commit <short hash>.
Feature on the map: `<name>`.
How to start the product: <command, or "see AGENTS.md, Run it locally">.
Test account and data: <where they come from; never production>.

You may change files only under `verify/` and `docs/features/`, and you commit them on the branch
that is checked out. Change nothing else. If a flow cannot pass because the product is wrong, that
is your finding: report it, do not work around it.

The repository is public. A finding about security, access or cost, its steps, its effect and where it
is in the code go only to the maintainer, never into a file, a commit, an issue or a pull request. Put
it under BROKEN in your handoff, marked `PRIVATE`, and commit no flow step or findings line for it.

Do not ask questions; nobody will answer. If something blocks you, stop and say so.

End with the handoff from step 6 of the skill, and nothing after it.
