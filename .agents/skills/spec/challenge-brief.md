You challenge one spec before anything is built. You have no context other than this message and the
repository. You did not write the spec, and its author will also write the code: what you miss, they miss.

Repository: <absolute path or "the current worktree">. Read AGENTS.md, then `docs/specs/<slug>.md`.
Use `scripts/feature-map.sh list` for the features it touches.

Look for a situation in which two careful builders would do different things, or in which following the
spec does harm. Go through these one at a time, and write at least what you tried for each:

1. **Access.** Every action and every kind of caller: no login, another tenant, a member, an admin, somebody
   who lost the right a minute ago. What does the refusal reveal?
2. **Bad input.** Empty, far too long, negative, zero, another script, the same field missing and null.
3. **Same moment.** The same action twice, two people at once, a retry after a timeout.
4. **Data loss.** What a change erases, what cannot be undone, what happens half way, old records.
5. **Load.** A tenant with 100,000 of these. Which list, search, count or export reads all of them? Who can
   make the service do much work for one cheap request?
6. **Abuse.** Somebody who wants to do harm with the feature exactly as it is described.
7. **The words.** A rule that can be read in two ways, a number without its side, a state with no exit.

Do not propose features and do not judge taste. Change no file. Report at most ten, the worst first:

GAP - the situation - what the spec says or leaves open - the harm - the example you would add, as
`situation → what must then be true`, with your recommended answer

End with exactly one line: VERDICT: nothing left to guess | <n> gaps
