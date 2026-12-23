// Coordinates a restore started from this session's own history panel with incoming 4409 conflicts.
import type { RestoreOutcome } from './types';

export type RestoredBy = 'me' | 'someone' | 'unknown';

export type SettleAction =
  | { action: 'unlock' }
  | { action: 'notice'; by: RestoredBy }
  | { action: 'reloadNow'; restoredGeneration: number };

export class RestoreTracker {
  private running = false;
  private waitingConflict = false;
  private pendingOutcome: { generation: number } | null = null;
  private unclearPending = false;

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    this.running = true;
    this.waitingConflict = false;
    this.pendingOutcome = null;
    this.unclearPending = false;
  }

  /** Called after a conflict loaded a generation newer/different from the one previously loaded. */
  onConflictLoaded(loadedGeneration: number): { noticeBy: RestoredBy | null } {
    if (this.running) {
      this.waitingConflict = true;
      return { noticeBy: null };
    }
    if (this.pendingOutcome !== null) {
      const target = this.pendingOutcome.generation;
      // Somebody else's, ahead of this one: the own restore still waits for its conflict.
      if (loadedGeneration < target) return { noticeBy: null };
      this.pendingOutcome = null;
      return { noticeBy: loadedGeneration > target ? 'someone' : 'me' };
    }
    if (this.unclearPending) {
      this.unclearPending = false;
      return { noticeBy: 'unknown' };
    }
    return { noticeBy: 'someone' };
  }

  settle(
    outcome: RestoreOutcome,
    loadedGeneration: number | null,
    hasLiveOrPendingSocket: boolean,
  ): SettleAction {
    this.running = false;
    if (outcome.kind === 'failed') {
      if (this.waitingConflict) {
        this.waitingConflict = false;
        return { action: 'notice', by: 'someone' };
      }
      return { action: 'unlock' };
    }
    if (outcome.kind === 'unclear') {
      if (this.waitingConflict) {
        this.waitingConflict = false;
        return { action: 'notice', by: 'unknown' };
      }
      this.unclearPending = true;
      return { action: 'unlock' };
    }
    // outcome.kind === 'restored'
    // A conflict that loaded an older generation than the restored one was not this restore's.
    const answered = this.waitingConflict && !(loadedGeneration !== null && loadedGeneration < outcome.generation);
    this.waitingConflict = false;
    if (answered) {
      const by: RestoredBy =
        loadedGeneration !== null && loadedGeneration > outcome.generation ? 'someone' : 'me';
      return { action: 'notice', by };
    }
    if (!hasLiveOrPendingSocket) {
      return { action: 'reloadNow', restoredGeneration: outcome.generation };
    }
    this.pendingOutcome = { generation: outcome.generation };
    return { action: 'unlock' };
  }
}
