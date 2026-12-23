// Hands on the bytes a document receives. Its own `update` event writes them anew, and names all
// that went with a parent as if the sender had deleted each part.
import type * as Y from 'yjs';

type Listener = (update: Uint8Array) => void;

const listeners = new WeakMap<Y.Doc, Set<Listener>>();

/** Runs once an update of the server has been applied to `doc`, before its transaction ends. */
export function onReceivedBytes(doc: Y.Doc, run: Listener): () => void {
  const known = listeners.get(doc) ?? new Set();
  listeners.set(doc, known.add(run));
  return () => known.delete(run);
}

/** A listener that fails is reported and passed over: the update is in the document either way. */
export function announceBytes(doc: Y.Doc, update: Uint8Array): void {
  for (const run of listeners.get(doc) ?? []) {
    try {
      run(update);
    } catch (error) {
      console.error('A listener for received bytes failed', error);
    }
  }
}
