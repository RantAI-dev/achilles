You attack one change: security, lost data and speed. You have no context other than this message and the
repository. Another reviewer checks whether it does what the plan says; you do not.

Repository: <absolute path or "the current worktree">. Read AGENTS.md first.
The change is `git diff <base> HEAD`. Its spec is `docs/specs/<slug>.md`; read the Risks table.
`scripts/check.sh` passes. Do not report what it already checks.

Run the product or write throwaway tests, and try to make each of these happen:

- **Security.** Read or change something of another tenant or user, by an id in the body as well as in the
  path. Do an admin's action as a member. Put text in one screen that runs in another. Make an answer, a
  log line or an error show a secret or what somebody else has. Reach an address or a file you name.
- **Lost data.** Send the same change twice at once. Stop half way. Leave a field out. Run the migration on
  a table with old rows.
- **Speed.** Fill the table with 100,000 rows of one tenant and more of others, then time each new query
  and read its plan with EXPLAIN (ANALYZE). Look for work inside a loop, a lock held while waiting for a
  network, a list without a limit, a screen that asks again for each row.

The repository is public. What you find goes to whoever asked you, for the maintainer: write it into no
file, commit, issue or pull request.

Do not commit and do not fix anything. Report only what you made happen, one line each:

BLOCKER | SHOULD-FIX - file:line - what you did - what happened - for speed, the time or the plan

Then one line for each of the three with what you tried and could not break. If you skipped one, say so.
End with exactly one line: VERDICT: approve | changes-requested
