// Undo of one person over one deck (rule W4). All transactions of one action are one step, taken
// back one transaction at a time, so that each stays as small as when it was made. Typing has no
// action: each of its items is a step of its own.
import * as Y from 'yjs';
import type { DeckHistory } from './deckModel';

/** Typing closer together than this is one step. */
const TYPING_MS = 500;

export interface History extends DeckHistory {
  /** The origin of the transactions of an action that undo takes back. */
  readonly origin: unknown;
  /** The transactions `write` makes are one step, and `write` calls `cut` before each. Gives the step's number. */
  step(write: () => void): number;
  destroy(): void;
}

/**
 * A required key that is not fixed (W4). Where two people wrote it at once, taking the own value back
 * deletes it and writes nothing in its place, and the server refuses a thing without it.
 */
function isRequired(item: Y.Item): boolean {
  const key = item.parentSub;
  const map = item.parent;
  if (key === null || !(map instanceof Y.Map) || !map._item) return false;
  const held = map._item.parent as Y.AbstractType<unknown>;
  // Where the thing is gone and cannot be asked what it is, every test below keeps the value.
  switch (held._item ? held._item.parentSub : 'pages') {
    case 'pages': {
      const type = map.get('type');
      return key === 'pos' || (key === 'parent' && type !== 'master') || ((key === 'colors' || key === 'fonts') && type !== 'slide' && type !== 'layout');
    }
    case 'elements': {
      const kind = map.get('kind');
      return key === 'pos' || (key === 'geom' && kind !== 'line' && kind !== 'image') || ((key === 'frame' || key === 'image') && !map.has('ph'));
    }
    case 'rows':
    case 'cols':
      return key === 'pos' || key === 'size';
    default:
      return false;
  }
}

/** Structure and required values are never taken back: other plain values, and text as the text binding takes it. */
function mayDelete(item: Y.Item): boolean {
  const content = item.content;
  if (!(content instanceof Y.ContentType)) return !isRequired(item);
  const type: Y.AbstractType<unknown> = content.type;
  // What still holds another person's text stays: `_length` counts what is not deleted.
  if (type instanceof Y.XmlText) return type._length === 0;
  if (type instanceof Y.XmlElement) return type.nodeName !== 'paragraph' || type._length === 0;
  return false;
}

/**
 * `replayed` is told the number of the action that undo (`-1`) or redo (`1`) took, once for each of
 * them.
 */
export function createHistory(doc: Y.Doc, textOrigin: unknown, replayed?: (action: number, sign: 1 | -1) => void): History {
  const origin = { name: 'slides' };
  // Not `images`: an entry is never deleted.
  const manager = new Y.UndoManager([doc.getMap('settings'), doc.getMap('pages')], {
    captureTimeout: TYPING_MS,
    trackedOrigins: new Set([origin, textOrigin]),
    deleteFilter: mayDelete,
  });
  let made = 0;
  let current: number | null = null;
  const listeners = new Set<() => void>();
  let dirty = false;

  const changed = () => void (dirty = true);
  const tell = () => {
    if (!dirty) return;
    dirty = false;
    for (const listener of listeners) listener();
  };
  manager.on('stack-item-added', ({ stackItem }) => {
    stackItem.meta.set('action', current);
    changed();
  });
  manager.on('stack-item-popped', changed);
  manager.on('stack-cleared', changed);
  doc.on('afterAllTransactions', tell);

  const replay = (kind: 'undo' | 'redo'): boolean => {
    const stack = () => (kind === 'undo' ? manager.undoStack : manager.redoStack);
    let done = false;
    // A step of which nothing is left is passed over, so that a press does something.
    while (!done && stack().length > 0) {
      const action = stack().at(-1)!.meta.get('action') as number | null;
      do {
        // The manager goes on to older items when one changes nothing: give it one at a time.
        const below = stack().splice(0, stack().length - 1);
        current = action;
        done = (kind === 'undo' ? manager.undo() : manager.redo()) !== null || done;
        current = null;
        stack().unshift(...below);
      } while (action !== null && stack().at(-1)?.meta.get('action') === action);
      if (action !== null) replayed?.(action, kind === 'undo' ? -1 : 1);
    }
    changed();
    tell();
    return done;
  };

  return {
    origin,
    manager,
    step(write) {
      const action = ++made;
      current = action;
      try {
        write();
      } finally {
        current = null;
        manager.stopCapturing();
        tell();
      }
      return action;
    },
    undo: () => replay('undo'),
    redo: () => replay('redo'),
    get canUndo() {
      return manager.undoStack.length > 0;
    },
    get canRedo() {
      return manager.redoStack.length > 0;
    },
    cut: () => manager.stopCapturing(),
    subscribe(run) {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    destroy() {
      doc.off('afterAllTransactions', tell);
      manager.destroy();
      listeners.clear();
    },
  };
}
