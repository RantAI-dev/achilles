// A model over an empty or a given document, with fixed randomness, that holds every update it sends
// against the contract.
import * as Y from 'yjs';
import { createDeckModel } from '../createDeckModel';
import { seedUpdate } from '../seed';
import { checkUpdate } from './checkUpdate';
import { copyOf } from './docOf';
import { seeded } from './random';

export type Shared = Y.Map<unknown>;
export const TEXT_ORIGIN = 'text';

export { copyOf };

export function seededDoc(): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, seedUpdate());
  return doc;
}

export function modelOf(doc: Y.Doc = seededDoc(), seed = 1) {
  // What each update was applied to, so that it can be checked alone.
  const behind = copyOf(doc);
  const sent: Uint8Array[] = [];
  // What came from elsewhere with the origin 'remote' is not sent again.
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') {
      sent.push(update);
      const found = checkUpdate(behind, update);
      if (found.length > 0) throw new Error(`an update breaks the contract: ${found.join(', ')}`);
    }
    Y.applyUpdate(behind, update);
  });
  const model = createDeckModel(doc, { textOrigin: TEXT_ORIGIN, random: seeded(seed) });
  const pages = doc.getMap<Shared>('pages');
  const elementsOf = (page: string) => pages.get(page)!.get('elements') as Y.Map<Shared>;
  return { doc, model, actions: model.actions, history: model.history, sent, pages, elementsOf };
}
