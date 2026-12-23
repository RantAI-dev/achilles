// The ways a session loses the right to go on as it is: a refused change, lost access, a refused
// sign-in, a conflict, a refetch, and the read of the fresh state each of them may need.
import type { NextStep } from './nextStep';
import { classifyHttpError, retryAfterDelay, type HttpFailure, type ReconnectBackoff } from './reconnect';
import type { RestoreTracker } from './restore';
import type { ReadState } from './serverBytes';
import type { SessionState, StaleCopy } from './sessionState';
import type { DocNotice, DocSyncDeps } from './types';

/** What the transitions need of the session around its state. */
export interface SessionCore {
  readonly deps: DocSyncDeps;
  readonly state: SessionState;
  readonly next: NextStep;
  readonly backoff: ReconnectBackoff;
  readonly restore: RestoreTracker;
  isDestroyed(): boolean;
  /** False once something newer cancelled the work of `id`. */
  isCurrent(id: number): boolean;
  /** Drops the socket, the call under way and the next step. */
  cancelActiveWork(): number;
  readState(): Promise<ReadState>;
  sessionAlive(): Promise<boolean>;
  startAttempt(): void;
  emit(): void;
}

const REFUSED_PROBE_MS = 20_000;
const UNKNOWN_REFUSAL: DocNotice = { kind: 'changeRefused', why: 'unknown' };

export function createRefusalHandlers(core: SessionCore) {
  const { deps, state, next, backoff, restore } = core;
  let consecutiveRefetches = 0;
  let sameCopyConflicts = 0;
  let aliveCheck = 0;

  /** The backoff, and at least the Retry-After of the answer. */
  function retryLater(failure: Extract<HttpFailure, { kind: 'retry' }>, run: () => void): void {
    const delay = backoff.nextDelay(deps.random);
    const asked = retryAfterDelay(failure.retryAfterSeconds, deps.random);
    next.after(Math.max(delay, asked), run, asked);
  }

  function stopAccessLost(): void {
    core.cancelActiveWork();
    state.markStale('stay', null);
    state.showTaken();
    state.stale = null;
    state.unbind();
    state.role = null;
    state.goTo('stopped');
    state.say({ kind: 'accessLost', canRead: false });
    core.emit();
  }

  async function unauthenticated(): Promise<void> {
    core.cancelActiveWork();
    state.queue.resetConnection();
    // Only the person goes on from here: a copy still on its way is loaded, never joined.
    if (state.stale) {
      if (state.stale.then === 'join') state.stale.then = 'stay';
      state.stale.resume = null;
    }
    state.goTo('stopped');
    state.unsayConnectionNotice();
    core.emit();
    const check = ++aliveCheck;
    let alive = true;
    try {
      alive = await core.sessionAlive();
    } catch {
      // No answer: nothing says the session has ended.
    }
    if (core.isDestroyed() || check !== aliveCheck || state.phase !== 'stopped') return;
    state.say({ kind: alive ? 'connectionRefused' : 'signedOut' });
    core.emit();
  }

  /** A ticket or a state that could not be had while no copy was being replaced. */
  function httpFailed(err: unknown, retry: () => void): void {
    const failure = classifyHttpError(err);
    if (failure.kind === 'forbidden') return stopAccessLost();
    if (failure.kind === 'unauthenticated') return void unauthenticated();
    if (failure.kind === 'unknown') return refuse(UNKNOWN_REFUSAL, 'readOnly');
    state.goTo(state.waitingPhase());
    core.emit();
    retryLater(failure, retry);
  }

  function refuse(notice: DocNotice, then: 'join' | 'readOnly'): void {
    core.cancelActiveWork();
    state.markStale(then, notice);
    if (notice.kind === 'accessLost' && then === 'readOnly') state.role = null;
    state.goTo('loading');
    state.say(notice);
    core.emit();
    void replace();
  }

  function conflict(): void {
    core.cancelActiveWork();
    state.markStale('join', null);
    state.goTo('loading');
    core.emit();
    void replace();
  }

  /** An own restore ended and no socket will bring its `conflict`. */
  function restored(generation: number): void {
    // A read that waits as long as the server asked stays where it is, and answers this restore too.
    if (state.stale && next.pending && next.pending.floorAt > deps.clock.now()) {
      state.stale.restoredTo = generation;
      return;
    }
    // Cancelling drops the probe of a paused document, so it is noted first.
    const probe =
      !state.stale && state.phase === 'paused'
        ? (next.pending ?? { run: core.startAttempt, dueAt: deps.clock.now(), floorAt: 0 })
        : null;
    core.cancelActiveWork();
    const stale = state.markStale('stay', null);
    stale.restoredTo = generation;
    stale.resume ??= probe;
    core.emit();
    void replace();
  }

  function resume(stale: StaleCopy): void {
    if (!stale.resume) return;
    const { run, dueAt, floorAt } = stale.resume;
    const now = deps.clock.now();
    next.after(dueAt - now, run, floorAt - now);
  }

  /** Reads the fresh state for the stale copy; every way to join one comes through here. */
  async function replace(): Promise<void> {
    if (!state.stale) return core.startAttempt();
    const id = core.cancelActiveWork();
    if (!deps.page.online()) return next.park(() => void replace());
    let read: ReadState;
    try {
      read = await core.readState();
    } catch (err) {
      if (core.isCurrent(id)) replaceFailed(err);
      return;
    }
    if (core.isCurrent(id)) loaded(read);
  }

  function loaded(read: ReadState): void {
    const stale = state.stale;
    if (!stale) return;
    const sameGeneration = read.generation === state.generation;
    if (sameGeneration && state.doc && !stale.refusal && stale.restoredTo === null && !stale.shown) {
      // The conflict was for the copy already here: it joins again with what was taken.
      state.queue.putBack(stale.taken);
      state.stale = null;
      state.goTo(state.waitingPhase());
      core.emit();
      sameCopyConflicts += 1;
      // A room that has not seen the restore yet says so again and again.
      if (sameCopyConflicts > 1) return next.after(backoff.nextDelay(deps.random), core.startAttempt);
      return core.startAttempt();
    }

    state.replaceWith(read.doc, read.generation);
    if (stale.then === 'join') state.goTo(stale.refusal ? 'joining' : state.waitingPhase());
    else if (stale.then === 'readOnly') state.goTo('readOnly');

    let by: 'me' | 'someone' | 'unknown' | null = null;
    if (stale.restoredTo !== null) by = read.generation > stale.restoredTo ? 'someone' : 'me';
    else if (!sameGeneration) by = restore.onConflictLoaded(read.generation).noticeBy;
    if (stale.refusal) {
      if (!stale.dismissed) state.say(stale.refusal);
    } else if (by !== null) {
      state.say({ kind: 'restored', by });
    }
    core.emit();
    if (stale.then === 'join') core.startAttempt();
    else resume(stale);
  }

  function replaceFailed(err: unknown): void {
    const stale = state.stale;
    if (!stale) return;
    const failure = classifyHttpError(err);
    if (failure.kind === 'forbidden') return stopAccessLost();
    state.showTaken();
    if (failure.kind === 'unauthenticated') return void unauthenticated();
    if (failure.kind === 'retry') {
      core.emit();
      return retryLater(failure, () => void replace());
    }
    if (stale.then === 'stay') {
      // A paused document still goes on by itself, so it asks again, at the pace of a probe.
      if (state.phase === 'paused') next.after(backoff.nextDelay(deps.random, REFUSED_PROBE_MS), () => void replace());
      return core.emit();
    }
    if (!stale.refusal) {
      // A conflict whose state is refused is a refused change, and is read once more as one.
      stale.refusal = UNKNOWN_REFUSAL;
      stale.then = 'readOnly';
      state.say(UNKNOWN_REFUSAL);
      core.emit();
      return void replace();
    }
    // Read only, and still stale: `continueEditing` reads again.
    state.goTo('readOnly');
    if (!stale.dismissed) state.say(stale.refusal);
    core.emit();
  }

  async function readForRefetch(): Promise<void> {
    const id = core.cancelActiveWork();
    if (!deps.page.online()) return next.park(() => void readForRefetch());
    let read: ReadState;
    try {
      read = await core.readState();
    } catch (err) {
      if (core.isCurrent(id)) httpFailed(err, () => void readForRefetch());
      return;
    }
    if (!core.isCurrent(id)) return;
    if (read.generation !== state.generation) {
      state.markStale('join', null);
      return loaded(read);
    }
    // Same generation: held until the queue drains after SYNC.
    state.fetched = read;
    core.startAttempt();
  }

  function refetch(): void {
    core.cancelActiveWork();
    state.queue.resetConnection();
    const mustWait = consecutiveRefetches > 0;
    consecutiveRefetches += 1;
    state.goTo(state.waitingPhase());
    core.emit();
    if (mustWait) next.after(backoff.nextDelay(deps.random), () => void readForRefetch());
    else void readForRefetch();
  }

  return {
    httpFailed,
    unauthenticated,
    refuse,
    conflict,
    restored,
    refetch,
    replace,
    synced: () => {
      consecutiveRefetches = 0;
      sameCopyConflicts = 0;
    },
  };
}

export type RefusalHandlers = ReturnType<typeof createRefusalHandlers>;
