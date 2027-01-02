# Spec: TODO(fill): the feature, in the words every role uses for it

Feature map: `docs/features/TODO(fill).md`

## Problem and user

TODO(fill): who has the problem, when it happens, and what it costs them. Two to four sentences.
The reason, not the solution: a builder who knows why does not have to guess at the edges.

## Scope

- TODO(fill): what a user can do afterwards that they cannot do now.

## Not in scope

- TODO(fill): what a reasonable builder might add and must not. Write None if there is nothing.

## Decisions

- TODO(fill): each answer from the interview that limits the build, stated as decided, with the
  reason in a clause. Write None if there are none.

## Design

- Kind: TODO(fill): `none` (no screen), `existing pattern` (like a screen that exists: say which), or
  `new flow` (a path or a layout the product does not have yet).
- TODO(fill): for a new flow, the approved image of each state, kept beside this file:
  `![empty](<slug>/empty.png)`. A link to the design tool may be added; it does not replace the image.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative: at least one row is positive and at least one negative.
Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | TODO(fill): what the user does → what must then be true | test |
| E2 | boundary | TODO(fill): the same at the edge → which side of the edge wins | test |
| E3 | negative | TODO(fill): what must be refused → what the user sees instead | verify |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | TODO(fill): E3 |
| Bad input: empty, too long, missing, null | TODO(fill) |
| Same moment: twice, or two people at once | TODO(fill) |
| Data loss: erased, half done, not undoable | TODO(fill) |
| Load: a tenant with 100,000 of these | TODO(fill): none: because … |

## Limits

- TODO(fill): numbers that must hold, each with its unit: time, size, count. Write None if none.

## Not built yet

Rules that are agreed and not in the product yet, in neutral words. Nothing here is checked, and
Risks and Slices name no P id. A row that a slice will build moves to "Examples of done" with the
next unused E id. Delete this section when there is nothing.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
