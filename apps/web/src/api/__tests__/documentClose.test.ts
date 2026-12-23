import { describe, expect, test } from 'bun:test';
import { documentCloseAction } from '../documentClose';

const RESTORED = 'An earlier version was restored. This document now shows it.';
const LOST = 'Your last edits were not saved.';

// Every CLOSE_* constant of crates/achilles-collab/src/protocol.rs.
const codes = [1001, 1009, 1013, 4400, 4401, 4403, 4408, 4409, 4429];
const everyState = [false, true].flatMap((restoredHere) =>
  [false, true].map((hasUnsavedEdits) => ({ restoredHere, hasUnsavedEdits })),
);

describe('documentCloseAction', () => {
  test('only 4409 of the server close codes asks for a reload', () => {
    for (const code of [...codes, 1000, 1006]) {
      for (const state of everyState) {
        const action = documentCloseAction({ code }, state);
        expect(action !== null).toBe(code === 4409);
      }
    }
  });

  test.each([
    ['conflict', false, false, RESTORED],
    ['conflict', false, true, `${RESTORED} ${LOST}`],
    ['conflict', true, false, null],
    ['conflict', true, true, LOST],
    [null, false, false, RESTORED],
    [undefined, false, true, `${RESTORED} ${LOST}`],
  ])('4409 %p, restored here %p, unsaved edits %p', (error, restoredHere, hasUnsavedEdits, message) => {
    expect(documentCloseAction({ code: 4409, error }, { restoredHere, hasUnsavedEdits })).toEqual({ reload: true, message });
  });

  // The document is the same one, so it is kept and the state is only fetched again.
  test.each(everyState)('4409 state_refetch asks for a refetch, in state %p', (state) => {
    expect(documentCloseAction({ code: 4409, error: 'state_refetch' }, state)).toEqual({ refetch: true });
  });
});
