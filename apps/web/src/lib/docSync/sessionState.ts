// What a session knows about its document, and the rules that hold on every way through it.
import * as Y from 'yjs';
import type { PendingStep } from './nextStep';
import { buildRecovery, mergeRecovery, type unsavedReader } from './recovery';
import { CONNECTION_NOTICES } from './snapshot';
import {
  SERVER_ORIGIN,
  type DocNotice,
  type DocPhase,
  type DocRole,
  type DocSnapshot,
  type DocState,
  type RecoveryCopy,
} from './types';
import { UpdateQueue, type QueuedUpdate } from './updateQueue';

/**
 * The copy on screen must not be joined or edited again: a fresh state replaces it first. Until then
 * the changes taken out of the queue live here, unsent, and are never sent from the old copy.
 */
export interface StaleCopy {
  /** The refusal to name. Null after a conflict or an own restore. */
  refusal: DocNotice | null;
  /** What follows the fresh copy: join, show it read only, or stay in the phase without a socket. */
  then: 'join' | 'readOnly' | 'stay';
  /** Whether a change the old copy still emits is this person's to keep. */
  readonly capture: boolean;
  taken: QueuedUpdate[];
  /** Set once `recovery` holds what was taken; `before` is the recovery without it. */
  shown: { before: RecoveryCopy | null } | null;
  /** The person dismissed the refusal before the fresh copy came. */
  dismissed: boolean;
  /** The generation of an own restore that reloads without a `conflict`. */
  restoredTo: number | null;
  /** The probe a paused document had coming. */
  resume: PendingStep | null;
}

export class SessionState {
  phase: DocPhase = 'loading';
  doc: Y.Doc | null = null;
  generation: number | null = null;
  role: DocRole | null = null;
  notice: DocNotice | null = null;
  recovery: RecoveryCopy | null = null;
  stale: StaleCopy | null = null;
  everLive = false;
  /** The state a `state_refetch` read, applied after the queue is sent. */
  fetched: DocState | null = null;
  readonly queue = new UpdateQueue();
  private dismissedKind: DocNotice['kind'] | null = null;

  constructor(
    private readonly onOwnChange: () => void,
    private readonly reader: ReturnType<typeof unsavedReader>,
  ) {}

  goTo(phase: DocPhase): void {
    if (phase !== this.phase) this.dismissedKind = null;
    this.phase = phase;
  }

  /** Where a session without a socket waits for its next one. */
  waitingPhase(): DocPhase {
    if (this.everLive) return 'reconnecting';
    return this.doc ? 'joining' : 'loading';
  }

  /** A dismissed notice does not come back while the phase stays the same. */
  say(notice: DocNotice): void {
    if (notice.kind !== this.dismissedKind) this.notice = notice;
  }

  unsayConnectionNotice(): void {
    if (this.notice && CONNECTION_NOTICES.has(this.notice.kind)) this.notice = null;
  }

  dismissNotice(): boolean {
    if (this.notice === null) return false;
    this.dismissedKind = this.notice.kind;
    if (this.stale?.refusal?.kind === this.notice.kind) this.stale.dismissed = true;
    this.notice = null;
    return true;
  }

  dismissRecovery(): boolean {
    if (this.recovery === null) return false;
    this.recovery = null;
    if (this.stale?.shown) {
      this.stale.shown.before = null;
      this.stale.taken = [];
    }
    return true;
  }

  editable(restoring: boolean): boolean {
    return (
      this.role === 'editor' &&
      this.stale === null &&
      !restoring &&
      (this.phase === 'draining' || this.phase === 'live' || this.phase === 'reconnecting')
    );
  }

  /** Changes without an acknowledgement that no recovery holds. */
  unsent(): readonly QueuedUpdate[] {
    const taken = this.stale && !this.stale.shown ? this.stale.taken : [];
    return taken.length > 0 ? [...taken, ...this.queue.all()] : this.queue.all();
  }

  /** A stale copy may build its recovery again, so what it holds is still unsaved. */
  forgetSavedReads(): void {
    if (this.queue.size === 0 && !this.stale?.taken.length) this.reader.forget();
  }

  snapshot(online: boolean, restoring: boolean): DocSnapshot {
    const { phase, doc, generation, role, notice, recovery } = this;
    const unsent = this.unsent().length;
    return { phase, doc, generation, role, editable: this.editable(restoring), online, unsent, notice, recovery };
  }

  markStale(then: StaleCopy['then'], refusal: DocNotice | null): StaleCopy {
    const capture = this.role === 'editor' || this.queue.size > 0;
    const stale = (this.stale ??= {
      refusal,
      then,
      capture,
      taken: [],
      shown: null,
      dismissed: false,
      restoredTo: null,
      resume: null,
    });
    stale.taken.push(...this.queue.takeAll());
    return stale;
  }

  /** The fresh state cannot be had: every taken change counts as missing, and is offered at once. */
  showTaken(): void {
    const stale = this.stale;
    if (!stale || !this.doc) return;
    stale.taken.push(...this.queue.takeAll());
    stale.shown ??= { before: this.recovery };
    this.recovery = mergeRecovery(stale.shown.before, this.missing(stale.taken, null));
  }

  /** Puts `fresh` in the place of the stale copy and keeps what it does not hold. */
  replaceWith(fresh: Y.Doc, generation: number): void {
    const stale = this.stale;
    if (stale) {
      stale.taken.push(...this.queue.takeAll());
      if (!stale.shown) this.recovery = mergeRecovery(this.recovery, this.missing(stale.taken, fresh));
      this.stale = null;
    }
    this.adopt(fresh, generation);
  }

  adopt(doc: Y.Doc, generation: number): void {
    this.unbind();
    this.doc = doc;
    this.generation = generation;
    this.fetched = null;
    doc.on('update', this.onUpdate);
  }

  unbind(): void {
    this.doc?.off('update', this.onUpdate);
    this.doc = null;
  }

  private missing(taken: readonly QueuedUpdate[], fresh: Y.Doc | null): RecoveryCopy | null {
    if (!this.doc) return null;
    return buildRecovery(this.doc, taken.map((entry) => entry.bytes), fresh, this.reader.read);
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === SERVER_ORIGIN) return;
    if (this.stale) {
      if (!this.stale.capture) return;
      this.queue.enqueue(update);
      if (this.stale.shown) this.showTaken();
    } else {
      if (this.role !== 'editor' || this.phase === 'readOnly') return;
      this.queue.enqueue(update);
    }
    this.onOwnChange();
  };
}
