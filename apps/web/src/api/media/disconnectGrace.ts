import type { MediaParticipantState } from './mediaSession';

/**
 * How long an abruptly dropped person stays on stage as a "Connection lost" placeholder.
 * LiveKit reports a cut-off participant disconnected only after its own timeout (about
 * 20 s in the cut20 measurement), and the person rejoins a few seconds after that, so
 * the placeholder bridges the gap instead of the tile vanishing and coming back.
 */
export const DISCONNECT_GRACE_MS = 30000;

export interface DisconnectGraceStore {
  /** Remembers one live remote's latest stage state, as the source of a placeholder. */
  remember(state: MediaParticipantState): void;
  /**
   * Turns the remembered state into a lost placeholder and starts the grace timer.
   * Returns false when the person was never on stage, so hint-only ghosts never stick.
   */
  hold(identity: string): boolean;
  /** Drops a placeholder and its timer, as when the person rejoins. */
  release(identity: string): void;
  /** Drops every placeholder held for one user, as when they rejoin under a new identity. */
  releaseForUser(userId: string): void;
  has(identity: string): boolean;
  list(): MediaParticipantState[];
  /** Ends every timer and placeholder. Call on disconnect and leave. */
  clearAll(): void;
}

export function createDisconnectGrace(
  onExpire: (identity: string) => void
): DisconnectGraceStore {
  const remembered = new Map<string, MediaParticipantState>();
  const held = new Map<string, MediaParticipantState>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelTimer(identity: string): void {
    const timer = timers.get(identity);
    if (timer) clearTimeout(timer);
    timers.delete(identity);
  }

  function release(identity: string): void {
    cancelTimer(identity);
    held.delete(identity);
    remembered.delete(identity);
  }

  return {
    remember(state) {
      remembered.set(state.identity, state);
    },
    hold(identity) {
      const state = remembered.get(identity);
      if (!state) return false;
      remembered.delete(identity);
      cancelTimer(identity);
      held.set(identity, {
        ...state,
        micOn: false,
        cameraOn: false,
        screenSharing: false,
        screenShareAudioOn: false,
        isSpeaking: false,
        handRaised: false,
        connectionQuality: 'lost',
      });
      timers.set(
        identity,
        setTimeout(() => {
          timers.delete(identity);
          held.delete(identity);
          onExpire(identity);
        }, DISCONNECT_GRACE_MS)
      );
      return true;
    },
    release,
    releaseForUser(userId) {
      for (const [identity, state] of [...held]) {
        if (state.userId === userId) release(identity);
      }
    },
    has: (identity) => held.has(identity),
    list: () => [...held.values()],
    clearAll() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      held.clear();
      remembered.clear();
    },
  };
}
