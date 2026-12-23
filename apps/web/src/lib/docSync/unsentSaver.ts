// Throttled persistence of unsent blocks and open recovery copies in the tab's store.
import type * as Y from 'yjs';
import type { PmNode } from '../docCodec';
import type { BlockRead } from './recovery';
import type { DocClock, RecoveryCopy, UnsentTextStore } from './types';

const SAVE_INTERVAL_MS = 300;

export class UnsentSaver {
  private timer: unknown = null;
  private lastSavedAt = -Infinity;
  private dirty = false;
  private saved = true;
  private destroyed = false;
  /** The blocks of the queue as last read well, saved again when a read fails. */
  private lastRead: PmNode[] = [];
  private seen: unknown[] = [null, null, 0, null];

  constructor(
    private readonly userId: string,
    private readonly assetId: string,
    private readonly title: string,
    private readonly store: UnsentTextStore,
    private readonly clock: DocClock,
    private readonly read: BlockRead,
    private readonly getState: () => {
      doc: Y.Doc | null;
      queued: readonly Uint8Array[];
      recovery: RecoveryCopy | null;
    },
  ) {}

  /** False while the last change is not in the store. */
  get stored(): boolean {
    return !this.dirty && this.saved;
  }

  /** Called on every change of the session, so no way of changing the unsent text is missed. */
  observe(): void {
    const { queued, recovery } = this.getState();
    if (queued.length === 0) this.lastRead = [];
    const now = [queued[0] ?? null, queued.at(-1) ?? null, queued.length, recovery];
    if (now.every((value, i) => value === this.seen[i])) return;
    this.seen = now;
    this.schedule();
  }

  private schedule(): void {
    if (this.destroyed) return;
    const { queued, recovery } = this.getState();
    if (queued.length === 0 && recovery === null) return this.forget();

    this.dirty = true;
    if (this.timer !== null) return;
    const wait = this.lastSavedAt + SAVE_INTERVAL_MS - this.clock.now();
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        if (!this.destroyed && this.dirty) this.writeNow();
      },
      Math.max(SAVE_INTERVAL_MS, wait),
    );
  }

  /** Writes what is not in the store yet, without waiting. */
  flush(): void {
    if (this.destroyed || this.stored) return;
    this.clearTimer();
    this.writeNow();
  }

  private forget(): void {
    this.clearTimer();
    this.dirty = false;
    this.saved = true;
    this.store.remove(this.userId, this.assetId);
  }

  private writeNow(): void {
    const { doc, queued, recovery } = this.getState();
    if (queued.length === 0 && recovery === null) return this.forget();
    const blocks: PmNode[] = [];
    if (recovery) blocks.push(...recovery.blocks);
    let failed = false;
    if (doc && queued.length > 0) {
      const read = this.read(doc, queued);
      if (read) this.lastRead = read;
      else failed = true;
      blocks.push(...this.lastRead);
    }
    this.dirty = false;
    this.lastSavedAt = this.clock.now();
    const written = this.store.save({
      userId: this.userId,
      assetId: this.assetId,
      title: this.title,
      blocks,
      savedAt: this.lastSavedAt,
    });
    // What the store holds is behind the queue, so closing the page must still ask.
    this.saved = written && !failed;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Cancels any pending timer without removing unsent text from storage. */
  destroy(): void {
    this.destroyed = true;
    this.clearTimer();
  }
}
