// Hands on the bytes a document receives. Its own `update` event writes them anew, and names all
// that went with a parent as if the sender had deleted each part.
import type * as Y from 'yjs';

type Listener = (update: Uint8Array) => void;

const listeners = new WeakMap<Y.Doc, Set<Listener>>();

/** Runs just before an update of the server is applied to `doc`, in the same transaction. */
export function onReceivedBytes(doc: Y.Doc, run: Listener): () => void {
  const known = listeners.get(doc) ?? new Set();
  listeners.set(doc, known.add(run));
  return () => known.delete(run);
}

export const announceBytes = (doc: Y.Doc, update: Uint8Array): void => listeners.get(doc)?.forEach((run) => run(update));
