# Achilles

Achilles is an all-in-one AI-native workspace suite (Docs, Wiki, Base, Tasks, Calendar, Chat, Email,
Meetings, Office, Admin/RBAC, AI Agents). The web app is `apps/web` (React 19, Vite 6, TypeScript 7,
Tailwind CSS v4, Bun). It runs against the Rust modular monolith in `crates/` (PostgreSQL, S3), or
in memory in demo mode. The specs are `docs/ARCHITECTURE.md` and `docs/REQUIREMENTS.md`.

## Commands

| What | Command |
|---|---|
| Everything, before any handoff | `scripts/check.sh` (budget: 10 minutes) |
| Only the parts your change can affect, while iterating | `scripts/check.sh --changed` (budget: 2 minutes) |
| One test | `(cd apps/web && bun test src/lib/__tests__/permissions.test.ts -t "name")` |
| Does it work when the product runs | `scripts/verify.sh` (not configured yet, exits 3; then it drives the flows and keeps evidence in `.evidence/`) |
| What "done" means for a feature | `scripts/spec.sh list` · `scripts/spec.sh examples <slug>` · `scripts/feature-map.sh list` |
| Run it locally | `(cd apps/web && bun run dev)` |
| Sync `docs/` snapshots into the web docs viewer | `(cd apps/web && bun run sync-docs)` |
| Regenerate `openapi.json` and `schema.gen.ts` after an endpoint change | `scripts/gen-api.sh` |
| Regenerate the WebAssembly output after a change to `wasm/` or a wrapped crate | `scripts/gen-wasm.sh` |
| Run the contract suite against a real server | `scripts/check.sh --part contract` (needs `TEST_DATABASE_URL` and `TEST_S3_*`) |
| Drop old test templates (`achilles_tmpl_*`) from the test PostgreSQL server | `scripts/test-db-clean.sh --drop` |

Use **Bun** (`bun`, `bun test`, `bun run`) for all JS/TS work — never npm, pnpm, or yarn.

## Where code lives

- `apps/web/src/modules/` — module UIs, one folder per module.
- `apps/web/src/components/` — shared UI primitives (shadcn + Base UI + Lucide) and layout shell.
- `apps/web/src/store/` — app state (`AchillesContext.tsx`).
- `apps/web/src/data/` — seed data (`seedData.ts`).
- `apps/web/src/types/` — shared TypeScript domain types.
- `apps/web/src/lib/` — RBAC/permission engine (`permissions.ts`), helpers, and unit tests (`__tests__/`).
- `apps/web/src/content/` — generated docs copies from `docs/` via `bun run sync-docs`. Never hand-edit.
- `docs/` — product & architecture specs (`REQUIREMENTS.md`, `ARCHITECTURE.md`, `conventions.md`,
  `cutover.md`). Read `docs/cutover.md` before touching `apps/web/src/api/`, `apps/web/src/demo/`
  or a server command: it defines the two doors, the transport router, `seed-dev`, `bootstrap`
  and the env variables that pick the mode.
- `crates/` — the Rust modular monolith workspace: the server and its domain crates.
- `.agents/skills/` — repo workflow skills (`feature`, `spec`, `slice`, `orchestrate`, `verify`, `improve`, `desk`, `sweep`, `adopt-guidelines`, `port-code`).

## Rules the gate enforces

`scripts/check.sh` and CI fail on these. A rule that exists only as a sentence here will be broken.

1. **Docs drift guard**: `apps/web/src/content/` must match `docs/REQUIREMENTS.md` and
   `docs/ARCHITECTURE.md` (`(cd apps/web && bun run sync-docs)` + `git diff --exit-code`).
2. **Web verification**: strict TypeScript (`bun run typecheck`), all unit tests (`bun test`), and
   production build (`bun run build`) via `scripts/check.sh --part web`.
3. **File size limit**: source files max 600 lines (1,000 for Rust); oversized files frozen in
   `.agents/size-baseline.tsv` may only shrink (`scripts/file-size.sh`).
4. **Suppression ratchet**: TypeScript suppressions frozen in `.agents/ratchet.lock` may only fall
   (`scripts/ratchet.sh`).
5. **Commit hygiene**: `type(scope): summary` (<= 72 chars, no trailing period, lowercase scope with
   no commas) and **no `Co-Authored-By:` or AI attribution trailers** (`.githooks/commit-msg`).

## Conventions

The same in every RantAI repository. The full list is `docs/conventions.md`; read it before you add
an endpoint, an error, a log line, a config variable or a table. The ones broken most often:

- Every error response is `{ "error": { "code", "message", "requestId" } }`, built by one function.
- A `code` is a row of `.agents/error-codes.tsv`. New code: add a row, run
  `scripts/error-codes.sh --write`. Never rename or remove a row. Its status comes from the table.
- No internal text in a message: no exception text, SQL or upstream response. Log it instead.
- JSON fields are `camelCase`; times are `2026-11-11T08:30:00.000Z` in fields ending `At`.
- The tenant column is `org_id` (docs/ARCHITECTURE.md §4), not the `tenant_id` that docs/conventions.md names. Every table scoped to an organization uses `org_id`.
- A list returns `{ "data": [...], "nextCursor": ... }`, never a bare array.
- Tests assert on the status and the `code`, not on message text.
- Commit subject: `type(scope): summary`, with no `Co-Authored-By` or AI attribution lines in commits
  or PRs.

## Working agreements

1. **Evidence, not claims.** "Green" means you ran `scripts/check.sh` after your last edit and can
   quote its last line. Anything you did not run is `not verified`.
2. **Never weaken a gate to get green.** No deleted or skipped tests, no suppression without a reason
   on the same line, no edits to anything in `.agents/protected-paths`. If a test is wrong, say so
   and stop. One exception: the `spec` and `slice` skills write `docs/specs/`, in a pull request of
   its own that the owner approves. A worker that builds never does.
3. **When the plan and the code disagree, do not pick a side silently.** Stop and report, or follow
   the code or contract test and list it under DEVIATIONS in your handoff.
4. **Stay in scope.** Change only the paths your task names. Everything else you noticed goes in the
   handoff.
5. **Proof depends on the change.** Logic or data: a test that failed before and passes now, in
   the module's existing test file. Visual: before and after captures. Server only: the test plus a
   short runtime transcript. Nobody will read your diff; the proof is what gets read.
6. **Comments say why, or nothing.** One line for a constraint the code cannot show. If a line looks
   wrong but is right, say why at that line, or the next reader will "fix" it.
7. **Search before you write.** Look for an existing helper first. A second copy is a review finding.
   New code goes in a file named for what it does, not at the bottom of the nearest big one. The
   gate fails a source file over 600 lines (1,000 for Rust), and a file already over that may only
   shrink.
8. **No new dependency** without the owner's approval. Say why you need it in the handoff.
9. **Keep the gate fast.** If it prints `check: SLOW`, or your change makes it slower, say so in the
   handoff. Speed comes from caching and from smaller crates or packages, never from removing tests.

## Traps

Things that went wrong in this repo. Add a line when the same mistake happens twice. Delete the line
once a lint rule or a test catches it.

- Editing `docs/REQUIREMENTS.md` or `docs/ARCHITECTURE.md` without running `(cd apps/web && bun run sync-docs)` breaks the docs drift check in `scripts/check.sh`.
- Several prototype files (`AchillesContext.tsx`, `seedData.ts`, module views) are already > 600 lines and frozen in `.agents/size-baseline.tsv`; extract new code into focused files instead of appending.
- Never add `Co-Authored-By:` or AI tool attribution lines to commits or PRs; `.githooks/commit-msg` rejects them.
- Two gates or workers sharing one `CARGO_TARGET_DIR` run each other's stale test binaries; give each lead and worker its own target dir and touch `CARGO_MANIFEST_DIR` users before the gate.
- `yjs` is pinned and patched in `apps/web/patches/`; updating it without dropping or renewing that patch loses letters on undo, so read the head of the patch file first.

## Roles

- You were asked to take a feature from an idea to a merged change, or do not know which step is
  next: load the `feature` skill. Its steps are `spec`, `slice`, `orchestrate`, `verify`, `improve`.
- A person wants something that is not written down yet: load the `spec` skill. Build nothing.
- You were asked to check that a change works in the running product: you are the **verifier**.
  Load the `verify` skill. You do not verify code you wrote.
- The owner or a reviewer corrected something: log it with `scripts/corrections.sh add`. When it
  says the correction is due, load the `improve` skill. A finding about security, access or cost is
  not logged: the repository is public, so its steps, its effect and where it is in the code go only
  to the maintainer, never into a file, a commit, an issue or a pull request.
- You are the long-lived thread connected to the tracker: you are the **desk**. Load the `desk` skill.
- Another agent gave you a brief: you are the **worker**. Follow the brief and end with its handoff.
- The desk, or a person, asked you to plan, delegate or review one feature: you are the **lead**.
  Load the `orchestrate` skill first.
- You were asked to bring this repository up to the guidelines, or to clean it up: load the
  `adopt-guidelines` skill.
- You were asked to move code to another language: load the `port-code` skill.

