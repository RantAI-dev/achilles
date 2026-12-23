// What a room asks of its kind of document (docKinds.ts names the kinds). Brings yjs, so only the
// room and the rules import it.
import * as Y from 'yjs';

export interface RulesContext {
  /** Whether the document may name this blob. */
  blobAllowed(blobId: string): boolean;
}

export interface DocumentCheck {
  /** Applies `update` to the check's copy and judges it. After a false answer the check is thrown away. */
  takes(update: Uint8Array): boolean;
  destroy(): void;
}

export interface DocumentRules {
  /** A check that starts from a copy of what `doc` holds, which the room keeps between updates. */
  open(doc: Y.Doc, context: RulesContext): DocumentCheck;
}

/**
 * The server is yrs, which keeps formats as they arrive. A plain Y.Doc runs formatting cleanup on
 * remote transactions, which would leave the room holding something no member holds.
 */
export function createServerDoc(options?: { gc: boolean }): Y.Doc {
  const doc = new Y.Doc(options);
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    (transaction as unknown as { _needFormattingCleanup: boolean })._needFormattingCleanup = false;
  });
  return doc;
}
