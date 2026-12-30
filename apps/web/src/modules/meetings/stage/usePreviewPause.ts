import { useCallback, useEffect, useRef, useState } from 'react';
import type { MeetingSessionPhase } from '../state/meetingSessionOutcomes';

/**
 * After a call, a waiting room or a question about a recording, the page before joining keeps the
 * camera off: a camera light that comes back by itself after Leave surprises people. The preview
 * starts again when the person presses the camera switch or opens a meeting again.
 */
export function usePreviewPause(meetingId: string | null, phase: MeetingSessionPhase, shown: boolean) {
  const [pausedFor, setPausedFor] = useState<string | null>(null);
  const beforeJoin = phase === 'idle' || phase === 'joining';
  useEffect(() => setPausedFor(null), [meetingId]);
  // The meeting that the call belongs to. For one render after a switch the phase is still that of the
  // meeting left behind, so the phase alone does not say whose call it is.
  const callOf = useRef<string | null>(null);
  useEffect(() => {
    callOf.current = beforeJoin ? null : meetingId;
  }, [beforeJoin]);
  useEffect(() => {
    if (!shown) setPausedFor(null);
    else if (!beforeJoin && callOf.current === meetingId) setPausedFor(meetingId);
  }, [beforeJoin, shown]);
  const resume = useCallback(() => setPausedFor(null), []);
  return { paused: pausedFor !== null && pausedFor === meetingId, resume };
}
