/**
 * Settles raw per-participant connection quality into the mark the stage may show.
 * LiveKit reports excellent, good, poor, lost and unknown, often in short bursts, so:
 * - `lost` shows at once;
 * - `poor` shows only after it held for 3 s without a break, except straight after
 *   `lost`: a poor report then means the person is connected again, so the mark
 *   leaves `lost` and shows `poor` at once instead of holding `lost` for ever;
 * - a shown mark clears only after 5 s of good or excellent.
 * Repeated reports of the same state do not restart its timer: quality updates arrive
 * periodically, so restarting would postpone the mark forever. A different state ends the
 * streak. `unknown` ends a poor streak but neither shows nor clears a mark.
 * Recorders never get a mark: an egress participant's quality says nothing about a person.
 */
export const POOR_HOLD_MS = 3000;
export const CLEAR_HOLD_MS = 5000;

export type ShownConnectionQuality = 'poor' | 'lost';

export interface RecorderLikeParticipant {
  identity: string;
  /** LiveKit ParticipantKind: the numeric EGRESS value, or its name. */
  kind?: string | number;
  hidden?: boolean;
  /** The real client's permission flags; there is no top-level `hidden` on a participant. */
  permissions?: { hidden?: boolean; recorder?: boolean };
}

/** True for recorders: egress kind, hidden, or an `EG_` identity. `egressKind` is the client's EGRESS value. */
export function isRecorderParticipant(
  participant: RecorderLikeParticipant,
  egressKind?: string | number
): boolean {
  return (
    participant.identity.startsWith('EG_') ||
    participant.hidden === true ||
    participant.permissions?.hidden === true ||
    participant.permissions?.recorder === true ||
    (egressKind !== undefined && participant.kind === egressKind) ||
    participant.kind === 'EGRESS' ||
    participant.kind === 2
  );
}

interface IdentityState {
  shown: ShownConnectionQuality | undefined;
  poorTimer: ReturnType<typeof setTimeout> | null;
  clearTimer: ReturnType<typeof setTimeout> | null;
}

export interface ConnectionQualityTracker {
  /** Feeds one raw quality report. Ignored reports (recorders) change nothing. */
  observe(identity: string, quality: string, ignored?: boolean): void;
  /** Feeds one participant report, ignoring recorders by kind, hidden flag or EG_ identity. */
  observeParticipant(quality: string, participant: RecorderLikeParticipant, egressKind?: string | number): void;
  get(identity: string): ShownConnectionQuality | undefined;
  /** Ends every timer for one identity and drops its mark. Call when the person leaves. */
  clear(identity: string): void;
  /** Ends every timer and mark. Call on disconnect and reconnect, so no stale mark survives. */
  clearAll(): void;
  /**
   * Ends every timer and mark for good and ignores every later report. Call at the start
   * of `leave()`, so a late event during the goodbye flush cannot emit. A session that can
   * connect again after a disconnect must `clearAll` instead of disposing.
   */
  dispose(): void;
}

export function createConnectionQualityTracker(onChange: () => void): ConnectionQualityTracker {
  const states = new Map<string, IdentityState>();
  let disposed = false;

  function stateFor(identity: string): IdentityState {
    let state = states.get(identity);
    if (!state) {
      state = { shown: undefined, poorTimer: null, clearTimer: null };
      states.set(identity, state);
    }
    return state;
  }

  function cancel(state: IdentityState, key: 'poorTimer' | 'clearTimer'): void {
    if (state[key]) {
      clearTimeout(state[key]);
      state[key] = null;
    }
  }

  function setShown(state: IdentityState, shown: ShownConnectionQuality | undefined): void {
    if (state.shown === shown) return;
    state.shown = shown;
    onChange();
  }

  function observe(identity: string, quality: string, ignored = false): void {
    if (ignored || disposed) return;
    const state = stateFor(identity);
    if (quality === 'lost') {
      cancel(state, 'poorTimer');
      cancel(state, 'clearTimer');
      setShown(state, 'lost');
      return;
    }
    if (quality === 'poor') {
      cancel(state, 'clearTimer');
      if (state.shown === 'poor' || state.poorTimer) return;
      // Poor after lost: the person is connected again, so leave `lost` now rather than
      // holding it until good quality (which may not come) clears it.
      if (state.shown === 'lost') {
        setShown(state, 'poor');
        return;
      }
      state.poorTimer = setTimeout(() => {
        state.poorTimer = null;
        setShown(state, 'poor');
      }, POOR_HOLD_MS);
      return;
    }
    if (quality === 'good' || quality === 'excellent') {
      cancel(state, 'poorTimer');
      if (!state.shown || state.clearTimer) return;
      state.clearTimer = setTimeout(() => {
        state.clearTimer = null;
        setShown(state, undefined);
      }, CLEAR_HOLD_MS);
      return;
    }
    // Unknown breaks a poor streak but neither shows nor clears a mark.
    cancel(state, 'poorTimer');
    cancel(state, 'clearTimer');
  }

  function drop(identity: string, state: IdentityState): void {
    cancel(state, 'poorTimer');
    cancel(state, 'clearTimer');
    states.delete(identity);
    if (state.shown) onChange();
  }

  return {
    observe,
    observeParticipant(quality, participant, egressKind) {
      observe(participant.identity, quality, isRecorderParticipant(participant, egressKind));
    },
    get: (identity) => states.get(identity)?.shown,
    clear(identity) {
      if (disposed) return;
      const state = states.get(identity);
      if (state) drop(identity, state);
    },
    clearAll() {
      if (disposed) return;
      let dropped = false;
      for (const [identity, state] of [...states]) {
        cancel(state, 'poorTimer');
        cancel(state, 'clearTimer');
        if (state.shown) dropped = true;
        states.delete(identity);
      }
      if (dropped) onChange();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      let dropped = false;
      for (const state of states.values()) {
        cancel(state, 'poorTimer');
        cancel(state, 'clearTimer');
        if (state.shown) dropped = true;
      }
      states.clear();
      if (dropped) onChange();
    },
  };
}
