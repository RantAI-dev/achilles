import { useEffect, useState } from 'react';
import type { MediaParticipantState } from '../../../api/media/mediaSession';

/**
 * The remote participant who has spoken for `holdMs` without a break. A short sound from someone
 * else does not take the main area, and the speaker stays there after they stop talking (Lark and
 * Meet hold the last speaker, so the main tile does not jump between pauses).
 */
export function useActiveSpeaker(participants: MediaParticipantState[], holdMs = 1500): string | null {
  const [current, setCurrent] = useState<string | null>(null);
  const speaking = participants.find((p) => !p.isLocal && p.isSpeaking)?.identity ?? null;

  useEffect(() => {
    // Nobody speaks: the timer below is cleared by its cleanup, so a break restarts the hold.
    if (speaking === null || speaking === current) return;
    const timer = setTimeout(() => setCurrent(speaking), holdMs);
    return () => clearTimeout(timer);
  }, [speaking, current, holdMs]);

  return current;
}
