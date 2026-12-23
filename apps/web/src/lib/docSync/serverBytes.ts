// What the server sends is checked here before it is used: whether a frame belongs on its socket,
// and whether Yjs can read its bytes.
import * as Y from 'yjs';
import { announceBytes } from './receivedBytes';
import { SERVER_ORIGIN, type DocState, type ServerFrame } from './types';

/** A state read over HTTP, with the document it makes. */
export interface ReadState extends DocState {
  doc: Y.Doc;
}

/** Throws for bytes Yjs cannot read, so such an answer counts as a failed read. */
export function openState(read: DocState): ReadState {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, read.update, SERVER_ORIGIN);
  return { ...read, doc };
}

export interface SocketStanding {
  /** The generation of the loaded document. */
  generation: number | null;
  /** True once this socket had its SYNC. */
  joined: boolean;
  /** True from HELLO until its SYNC. */
  syncOwed: boolean;
}

/** An ACK before SYNC fits: the queue ignores it (nothing is in flight). */
export function fitsSocket(frame: ServerFrame, socket: SocketStanding): boolean {
  if (frame.type !== 'sync' && frame.type !== 'update' && frame.type !== 'ack') return true;
  if (frame.generation !== socket.generation) return false;
  if (frame.type === 'sync') return socket.syncOwed;
  return frame.type === 'ack' || socket.joined;
}

/** Whether Yjs can read the bytes, tried on a document of their own. */
export const canRead = (update: Uint8Array): boolean => applyServerBytes(new Y.Doc(), [update]);

/** Applies in one transaction. False when Yjs cannot read one of them; nothing is thrown. */
export function applyServerBytes(doc: Y.Doc, updates: readonly (Uint8Array | null)[]): boolean {
  try {
    doc.transact(() => {
      for (const update of updates) {
        if (!update) continue;
        Y.applyUpdate(doc, update, SERVER_ORIGIN);
        // Only what could be read is handed on; the transaction's end still comes after this.
        announceBytes(doc, update);
      }
    }, SERVER_ORIGIN);
    return true;
  } catch {
    return false;
  }
}
