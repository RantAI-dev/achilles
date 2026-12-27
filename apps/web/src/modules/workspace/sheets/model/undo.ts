// Undo over the content of the workbook. All transactions of one action are one step, replayed one
// transaction at a time, so that each stays as small as when it was made.
import * as Y from 'yjs';
import type { rootsOf } from './bookMirror';

type Kind = 'undo' | 'redo';

export class History {
  private readonly manager: Y.UndoManager;
  private action = 0;
  private current: number | null = null;

  constructor(roots: ReturnType<typeof rootsOf>, tracked: unknown) {
    // Roots, so that sheets made later are covered; structure stays out by its origin.
    this.manager = new Y.UndoManager([roots.order, roots.sheets, roots.names, roots.settings], {
      trackedOrigins: new Set([tracked]),
      captureTimeout: 0,
      // Undo puts no name back when two people renamed the sheet at once; then the present one stays.
      deleteFilter: ({ parentSub, parent }) => !(parentSub === 'name' && (parent as Y.AbstractType<unknown>).parent === roots.sheets),
    });
    this.manager.on('stack-item-added', ({ stackItem }) => stackItem.meta.set('action', this.current));
  }

  /** The origin of the transactions that undo and redo make. */
  get origin(): unknown {
    return this.manager;
  }

  /** A number for actions that are to be one step, to give to `begin`. */
  group(): number {
    this.action += 1;
    return this.action;
  }

  /** The transactions until `end` are one action, or a part of the one that `group` numbers. */
  begin(group?: number): void {
    this.current = group ?? this.group();
  }

  end(): void {
    this.current = null;
  }

  stopCapturing(): void {
    this.manager.stopCapturing();
  }

  /** The number of transactions that undoing or redoing the latest action takes. */
  size(kind: Kind): number {
    const stack = this.stack(kind);
    const action = stack.at(-1)?.meta.get('action');
    let size = 0;
    while (size < stack.length && stack[stack.length - 1 - size].meta.get('action') === action) size += 1;
    return size;
  }

  can(kind: Kind): boolean {
    return this.stack(kind).length > 0;
  }

  /**
   * Undoes or redoes the latest action, one transaction for each `next`. An action of which nothing
   * is left, because others wrote over all of it, is passed over.
   */
  *replay(kind: Kind): Generator<number, void> {
    const stack = this.stack(kind);
    let changed = false;
    let done = 0;
    while (!changed && stack.length > 0) {
      const action = stack[stack.length - 1].meta.get('action');
      while (stack.length > 0 && stack[stack.length - 1].meta.get('action') === action) {
        // The caller's turn, only when another transaction follows.
        if (done > 0) yield done;
        // The manager goes on to older items when one changes nothing; give it one at a time.
        const below = stack.splice(0, stack.length - 1);
        this.current = action as number;
        try {
          const result = kind === 'undo' ? this.manager.undo() : this.manager.redo();
          changed ||= result !== null;
        } finally {
          // Also when Yjs throws: that costs the one step, not all older ones.
          this.current = null;
          stack.unshift(...below);
        }
        done += 1;
      }
    }
  }

  destroy(): void {
    this.manager.destroy();
  }

  private stack(kind: Kind) {
    return kind === 'undo' ? this.manager.undoStack : this.manager.redoStack;
  }
}
