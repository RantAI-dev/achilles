import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { useIsPhone } from '../../lib/phone';
import { useAchilles } from '../../store/AchillesContext';
import { MeetingPlacementContext, type MeetingPlacement } from './state/meetingPlacement';
import { setActiveMeetingId } from './state/meetingsNav';
import { setHasActiveMeeting } from './state/activeMeetingStore';
import { lazyWithRetry } from '../../lib/lazyLoad';
import { LazyLoadBoundary } from '../../components/lazy/LazyLoadBoundary';
import type { MeetingSessionPhase } from './state/useMeetingSession';

const MeetingsModule = lazyWithRetry(() =>
  import('./MeetingsModule').then((m) => ({ default: m.MeetingsModule }))
);

/** Phases that keep the module (and its session) mounted while the page is hidden. */
const HELD_PHASES: ReadonlySet<MeetingSessionPhase> = new Set([
  'joining',
  'waiting',
  'consent',
  'connected',
]);

export interface MeetingLayerProps {
  /** The element inside the main area the page portals into while showing. */
  slot: HTMLElement | null;
  /** The meetings page is the showing module in prototype mode. */
  active: boolean;
  /** The meetings module is among the shell's modules. */
  allowed: boolean;
  /** On a phone, a meeting fills the screen while its detail is open. */
  phoneDetailOpen: boolean;
}

/**
 * Mounted once in the shell, outside the page area, so a live meeting survives leaving it.
 * The module reports its session phase here; while a phase is held the module stays mounted
 * and its page portals into the shell's slot only while showing.
 */
export function MeetingLayer({ slot, active, allowed, phoneDetailOpen }: MeetingLayerProps) {
  const { canAccess } = useAccess();
  const sessionEpoch = useSessionEpoch();
  const { setAppMode, setActiveModule } = useAchilles();
  const isPhone = useIsPhone();

  const [held, setHeld] = useState<{ meetingId: string; phase: MeetingSessionPhase } | null>(null);
  const [noticeHost, setNoticeHost] = useState<HTMLDivElement | null>(null);
  const epochRef = useRef(sessionEpoch);

  // A new session (persona, logout, org change) or lost access ends the hold at once; the
  // module unmounts then, and its session leaves with it.
  useEffect(() => {
    if (epochRef.current !== sessionEpoch) {
      epochRef.current = sessionEpoch;
      setHeld(null);
    }
  }, [sessionEpoch]);
  useEffect(() => {
    if (!allowed || !canAccess('meetings')) setHeld(null);
  }, [allowed, canAccess]);

  const onActiveSession = useCallback((meetingId: string | null, phase: MeetingSessionPhase) => {
    if (!meetingId) return;
    setHeld((prev) => {
      if (HELD_PHASES.has(phase)) {
        return prev?.meetingId === meetingId && prev.phase === phase
          ? prev
          : { meetingId, phase };
      }
      // A non-held phase ends any hold: for this meeting the session is over, and for another
      // meeting the page has moved on (a pick while joining or waiting), releasing the old hold.
      return null;
    });
  }, []);

  const heldMeetingId = held?.meetingId ?? null;
  const onReturnToMeeting = useCallback(() => {
    if (!heldMeetingId) return;
    setAppMode('prototype');
    setActiveModule('meetings');
    setActiveMeetingId(heldMeetingId);
  }, [heldMeetingId, setAppMode, setActiveModule]);

  const away = Boolean(held) && (!active || (isPhone && !phoneDetailOpen));

  // A held meeting is live media: a failed load elsewhere must not offer a page reload.
  useEffect(() => {
    setHasActiveMeeting(Boolean(held));
    return () => setHasActiveMeeting(false);
  }, [held]);

  // While away, a notice portals here: above the floating windows and every overlay. When
  // another element owns the screen (fullscreen), the notice goes inside that element instead.
  const [noticeContainer, setNoticeContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!away) {
      setNoticeContainer(null);
      return;
    }
    // Track fullscreen live while away: another element may take or leave fullscreen after
    // this meeting went away, and a stale container would strand the notice behind it.
    const syncNoticeContainer = () => {
      const fullscreen = document.fullscreenElement as HTMLElement | null;
      if (fullscreen && fullscreen.tagName !== 'HTML' && fullscreen.tagName !== 'VIDEO') {
        setNoticeContainer(fullscreen);
      } else {
        setNoticeContainer(noticeHost);
      }
    };
    syncNoticeContainer();
    document.addEventListener('fullscreenchange', syncNoticeContainer);
    return () => document.removeEventListener('fullscreenchange', syncNoticeContainer);
  }, [away, noticeHost]);

  const placement: MeetingPlacement = {
    inline: false,
    slot,
    away,
    noticeHost: away ? (noticeContainer ?? noticeHost) : null,
    pinnedId: heldMeetingId,
    onActiveSession,
    onReturnToMeeting,
  };

  return (
    <>
      <div
        ref={setNoticeHost}
        data-call-overlay=""
        className="pointer-events-auto fixed left-0 top-0 z-[70] h-0 w-0"
      />
      <LazyLoadBoundary
        resetKey={active ? 'meetings' : 'away'}
        portalTarget={active ? slot : null}
        label="meetings"
      >
        {(active || held) && (
          <Suspense fallback={null}>
            <MeetingPlacementContext.Provider value={placement}>
              <MeetingsModule />
            </MeetingPlacementContext.Provider>
          </Suspense>
        )}
      </LazyLoadBoundary>
    </>
  );
}
