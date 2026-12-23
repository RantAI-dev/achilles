// What a client of the document socket does when the server closes it with 4409. The close is sent by
// crates/achilles-collab/src/protocol.rs (CLOSE_STALE_GENERATION), with the `ERROR` code `conflict`
// after a restore and `state_refetch` when the first answer was too large for the socket.

const CLOSE_STALE_GENERATION = 4409;
const STATE_REFETCH = 'state_refetch';

const RESTORED = 'An earlier version was restored. This document now shows it.';
const LOST_EDITS = 'Your last edits were not saved.';

/**
 * Null for every close but 4409. On `reload` the client must not reconnect with the document it holds
 * nor send kept edits: it loads `GET /v1/crdt/{assetId}/state` into a new one. `message` is what to
 * tell the person, if anything.
 */
export function documentCloseAction(
  close: { code: number; error?: string | null },
  state: { restoredHere: boolean; hasUnsavedEdits: boolean },
): { reload: true; message: string | null } | { refetch: true } | null {
  if (close.code !== CLOSE_STALE_GENERATION) return null;
  if (close.error === STATE_REFETCH) return { refetch: true };
  const said = [state.restoredHere ? null : RESTORED, state.hasUnsavedEdits ? LOST_EDITS : null].filter(Boolean);
  return { reload: true, message: said.length > 0 ? said.join(' ') : null };
}
