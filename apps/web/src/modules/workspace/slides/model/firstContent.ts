// The first content of a deck goes in as it is, byte for byte, before the first change (docs/slides.md).
import * as Y from 'yjs';
import { randomUuid } from '../../../../lib/randomUuid';
import { SEED_CLIENT, seedUpdate } from './seed';

export const isEmpty = (doc: Y.Doc): boolean => doc.store.clients.size === 0;

/** New blocks of the client of the seed are refused, so nobody else writes as it. */
export function avoidSeedClient(doc: Y.Doc): void {
  while (doc.clientID === SEED_CLIENT) doc.clientID = Number.parseInt(randomUuid().slice(0, 8), 16);
}

const SEEDED = { name: 'slides.seed' };

/** Puts the seed into an empty document, as an update of its own, which `send` also gets. */
export function seedIfEmpty(doc: Y.Doc, send?: (update: Uint8Array) => void): void {
  if (!isEmpty(doc)) return;
  avoidSeedClient(doc);
  const update = seedUpdate();
  Y.applyUpdate(doc, update, SEEDED);
  send?.(update);
}
