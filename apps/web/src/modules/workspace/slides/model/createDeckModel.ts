// The model of one deck: what is read of it, what can be done to it, and undo. An empty document
// reads as the seed, from a document of its own, until something is in it.
import * as Y from 'yjs';
import { randomUuid } from '../../../../lib/randomUuid';
import { createActions, type Submit, type View } from './actions';
import { TooLarge } from './copy';
import type { DeckChange, DeckModel } from './deckModel';
import { avoidSeedClient, isEmpty, seedIfEmpty } from './firstContent';
import { createHistory } from './history';
import { createLimits } from './limits';
import { createDeckReader } from './reader';
import { seedUpdate } from './seed';
import { addsOf, apply } from './writer';

function random64(): bigint {
  const hex = randomUuid().replace(/-/g, '');
  return BigInt(`0x${hex.slice(0, 8)}${hex.slice(-8)}`);
}

export function createDeckModel(doc: Y.Doc, options: { textOrigin: unknown; random?: () => bigint }): DeckModel {
  const { textOrigin, random = random64 } = options;
  avoidSeedClient(doc);
  let standIn: Y.Doc | null = null;
  if (isEmpty(doc)) Y.applyUpdate((standIn = new Y.Doc()), seedUpdate());
  const source = () => standIn ?? doc;

  const listeners = new Set<(change: DeckChange) => void>();
  const asked = new Set<string>();
  // One listener that throws takes nothing from the others.
  const forward = (change: DeckChange) => {
    const errors: unknown[] = [];
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  };
  let reader = createDeckReader(source(), { textOrigin });
  reader.subscribe(forward);

  let arrived: DeckChange | null = null;
  const follow = (transaction: Y.Transaction) => {
    if (!standIn || isEmpty(doc)) return;
    reader.destroy();
    standIn.destroy();
    standIn = null;
    reader = createDeckReader(doc, { textOrigin });
    reader.subscribe(forward);
    arrived = { list: true, pages: new Set(asked), mine: transaction.local || transaction.origin === textOrigin };
  };
  const tell = () => {
    const change = arrived;
    arrived = null;
    if (change) forward(change);
  };
  doc.on('afterTransaction', follow);
  doc.on('afterAllTransactions', tell);

  const limits = createLimits(source);
  const history = createHistory(doc, textOrigin, limits.replayed);
  const view = (): View => ({ doc: source(), read: reader, random });

  let writes = 0;
  const submit: Submit = (plan, none) => {
    let planned;
    try {
      planned = plan(view());
    } catch (error) {
      if (error instanceof TooLarge) return { refused: error.limited };
      throw error;
    }
    if (!planned) return none;
    if ('refused' in planned) return planned;
    if (planned.writes.length === 0) return planned.result;
    const adds = addsOf(planned);
    const over = limits.refused(adds);
    if (over) return { refused: over };
    if (standIn) {
      seedIfEmpty(doc);
      // What was planned holds the types of the stand-in.
      return submit(plan, none);
    }
    avoidSeedClient(doc);
    limits.spend(apply(doc, history, planned.writes), adds);
    writes += 1;
    return planned.result;
  };

  return {
    get size() {
      return reader.size;
    },
    slides: () => reader.slides(),
    layouts: () => reader.layouts(),
    page(id) {
      asked.add(id);
      return reader.page(id);
    },
    notes(slide) {
      asked.add(slide);
      return reader.notes(slide);
    },
    // Nothing of the stand-in may be written to.
    body: (place) => (standIn ? null : reader.body(place)),
    textRules: (place) => reader.textRules(place),
    theme: (page) => reader.theme(page),
    outline: (page, element) => reader.outline(page, element),
    subscribe(run) {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    actions: createActions(submit),
    get writes() {
      return writes;
    },
    history,
    noteSynced: limits.noteSynced,
    destroy() {
      doc.off('afterTransaction', follow);
      doc.off('afterAllTransactions', tell);
      history.destroy();
      reader.destroy();
      standIn?.destroy();
      listeners.clear();
    },
  };
}
