import { useEffect, useRef, useState } from 'react';
import type { MeetingPlacement } from './meetingPlacement';
import type { MeetingSessionPhase } from './useMeetingSession';

export interface MeetingAwayEffectsInput {
  placement: MeetingPlacement;
  meetingId: string | undefined;
  phase: MeetingSessionPhase;
  /** The newest live chat message id, or null. */
  liveMessageId: string | null;
  activeMeetingId: string | null;
  hasConsentPrompt: boolean;
  showToast: (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void;
  /** Called when the page goes away, to close dialogs that must not reopen on return. */
  onAway: () => void;
}

export interface MeetingAwayEffects {
  /** Live message id seen while away; its preview is suppressed on return. */
  suppressPreviewId: string | null;
  /** When this tab connected, for the away window's timer. */
  connectedAtMs: number | null;
  /** The other meeting picked while connected, asking Leave first; otherwise null. */
  switchTarget: string | null;
}

/**
 * The page's reactions to being hidden while its session stays live: reporting to the layer,
 * keeping chat unread and previews stale-free, and announcing a session that ends away.
 */
export function useMeetingAwayEffects({
  placement,
  meetingId,
  phase,
  liveMessageId,
  activeMeetingId,
  hasConsentPrompt,
  showToast,
  onAway,
}: MeetingAwayEffectsInput): MeetingAwayEffects {
  const away = placement.away;

  useEffect(() => {
    if (meetingId) placement.onActiveSession(meetingId, phase);
  }, [placement.onActiveSession, meetingId, phase]);

  const [suppressPreviewId, setSuppressPreviewId] = useState<string | null>(null);
  useEffect(() => {
    if (away && liveMessageId) setSuppressPreviewId(liveMessageId);
  }, [away, liveMessageId]);

  const [connectedAtMs, setConnectedAtMs] = useState<number | null>(null);
  useEffect(() => {
    if (phase === 'connected') setConnectedAtMs((prev) => prev ?? Date.now());
    if (phase === 'idle') setConnectedAtMs(null);
  }, [phase]);

  // Only the away edge matters; the callback itself is a state setter.
  useEffect(() => {
    if (away) onAway();
  }, [away]);

  // A fullscreen <video> cannot host a portal; leave it only when a notice actually needs to show.
  useEffect(() => {
    if (!away || !hasConsentPrompt) return;
    const leaveVideoFullscreen = () => {
      if (document.fullscreenElement?.tagName === 'VIDEO') {
        document.exitFullscreen?.().catch(() => {});
      }
    };
    leaveVideoFullscreen();
    document.addEventListener('fullscreenchange', leaveVideoFullscreen);
    return () => document.removeEventListener('fullscreenchange', leaveVideoFullscreen);
  }, [away, hasConsentPrompt]);

  const previousPhaseRef = useRef(phase);
  useEffect(() => {
    const was = previousPhaseRef.current;
    previousPhaseRef.current = phase;
    if (!away || was === phase) return;
    let text: string | null = null;
    if (phase === 'removed') text = 'You were removed from the meeting';
    else if (phase === 'ended') text = 'The meeting has ended';
    else if (phase === 'declined' || phase === 'not_admitted' || phase === 'locked') {
      text = 'Could not join the meeting';
    }
    if (text) showToast(text, undefined, 'info');
  }, [away, phase, showToast]);

  // Picking another meeting while connected asks first; picking none (the phone list) does not.
  const switchTarget =
    placement.pinnedId &&
    phase === 'connected' &&
    !hasConsentPrompt &&
    activeMeetingId !== null &&
    activeMeetingId !== placement.pinnedId
      ? activeMeetingId
      : null;

  return { suppressPreviewId, connectedAtMs, switchTarget };
}
