// Undo of one person over one deck (rule W4). All transactions of one action are one step, taken
// back one transaction at a time, so that each stays as small as when it was made. Typing has no
// action: each of its items is a step of its own.
import * as Y from 'yjs';
import type { Refused } from './actions';
import type { DeckHistory } from './deckModel';
import { createUndoLimits, type StackItem } from './undoLimits';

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

/** Takes back, or brings again, the newest item of a manager and no older one. */
function takeOne(manager: Y.UndoManager, kind: 'undo' | 'redo'): boolean {
  const stack = kind === 'undo' ? manager.undoStack : manager.redoStack;
  // The manager goes on to older items when one changes nothing: give it one at a time.
  const below = stack.splice(0, stack.length - 1);
  try {
    return (kind === 'undo' ? manager.undo() : manager.redo()) !== null;
  } finally {
    // Also when Yjs throws: that costs the one step, not all older ones.
    stack.unshift(...below);
  }
}

/** The items on top of a stack that are one step: those of one action, or one of typing. */
function stepOn(stack: readonly StackItem[]): StackItem[] {
  const action = stack.at(-1)!.meta.get('action') as number | null;
  let from = stack.length - 1;
  while (action !== null && from > 0 && stack[from - 1].meta.get('action') === action) from--;
  return stack.slice(from);
}

/**
 * `replayed` is told the number of the action that undo (`-1`) or redo (`1`) took, once for each of
 * them.
 */
export function createHistory(doc: Y.Doc, textOrigin: unknown, replayed?: (action: number, sign: 1 | -1) => void): History {
  const origin = { name: 'slides' };
  // Not `images`: an entry is never deleted.
  const managerOf = (on: Y.Doc, trackedOrigins: unknown[]) =>
    new Y.UndoManager([on.getMap('settings'), on.getMap('pages')], {
      captureTimeout: TYPING_MS,
      trackedOrigins: new Set(trackedOrigins),
      deleteFilter: mayDelete,
    });
  const manager = managerOf(doc, [origin, textOrigin]);
  const limits = createUndoLimits(doc);
  let made = 0;
  let current: number | null = null;
  const listeners = new Set<() => void>();
  let dirty = false;
  let replaying = false;

  const changed = () => void (dirty = true);
  // One press is one notice, after its last transaction.
  const tell = () => {
    if (!dirty || replaying) return;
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

  /** The transactions of a step as they would run on a copy of the document, with all the manager holds. */
  const rehearsal = (kind: 'undo' | 'redo', transactions: number) => (copy: Y.Doc) => {
    const twin = managerOf(copy, []);
    twin.undoStack = [...manager.undoStack];
    twin.redoStack = [...manager.redoStack];
    return Array.from({ length: transactions }, () => () => void takeOne(twin, kind));
  };

  /** Takes the next step that has something left, unless a limit holds it back. */
  const takeStep = (kind: 'undo' | 'redo'): boolean | Refused => {
    const stack = () => (kind === 'undo' ? manager.undoStack : manager.redoStack);
    let done: boolean | Refused = false;
    // A step of which nothing is left is passed over, so that a press does something.
    while (done === false && stack().length > 0) {
      const items = stepOn(stack());
      let over: ReturnType<typeof limits.passed>;
      try {
        over = limits.passed(items, rehearsal(kind, items.length));
      } catch (error) {
        // A step over a limit waits for room. One that throws on the copy always would, and block all older ones.
        stack().splice(-items.length);
        changed();
        throw error;
      }
      if (over) done = { refused: over };
      else {
        const action = items[0].meta.get('action') as number | null;
        // A step that throws, or of which nothing is left, raises no event of its own.
        changed();
        for (let left = items.length; left > 0; left--) {
          current = action;
          done = takeOne(manager, kind) || done;
          current = null;
        }
        if (action !== null) replayed?.(action, kind === 'undo' ? -1 : 1);
      }
    }
    return done;
  };

  const replay = (kind: 'undo' | 'redo'): boolean | Refused => {
    replaying = true;
    try {
      return takeStep(kind);
    } finally {
      replaying = false;
      current = null;
      tell();
    }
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
      limits.destroy();
      listeners.clear();
    },
  };
}
