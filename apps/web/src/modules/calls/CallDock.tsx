import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { PhoneOff } from 'lucide-react';
import type { CallSnapshot } from '../../api/clients/calls';
import type { MeetingReaction } from '../../api/media/mediaSession';
import { useMeetingDetail } from '../../api/queries/useMeetings';
import { Button } from '../../components/ui/button';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { StageAudio } from '../meetings/stage/StageAudio';
import { DEVICE_CHANGE_FAILED } from '../meetings/stage/controls/DeviceToggleButton';
import { useStageViewState } from '../meetings/stage/useStageViewState';
import { useMeetingSession } from '../meetings/state/useMeetingSession';
import { CallFloatingWindow } from './CallFloatingWindow';
import { CallFullView } from './CallFullView';
import { useInlineError, type CallBarState } from './CallControls';
import { useCallStageHost } from './CallStageHostContext';
import { formatCallDuration } from './callLabels';
import { useCallPeople } from './useCallPeople';
import { useOpenCallConversation } from './useOpenCallConversation';
import type { UserProfile } from '../../types/achilles';
import { useNow } from './useNow';
import { useCallWindowBottomInset } from './state/callWindowInset';
import { INITIAL_CALL_VIEW, type CallViewAction, type CallViewState } from './state/callView';

export interface CallDockProps {
  call: CallSnapshot;
  /** `connecting`: answered or started here. `live` and `rejoinable`: see the shell's call phase. */
  phase: 'connecting' | 'live' | 'rejoinable';
  userId: string;
  /** The person's name or the group name, for the rejoin bar. */
  title: string;
  /** This tab started or accepted the call. Only such a call joins the media on its own (R2). */
  owned: boolean;
  /** The user chose "Accept with audio only" for this call (R6). */
  audioOnly: boolean;
  /** Set when the user pressed Rejoin for this call; the dock joins once per value (R3). */
  rejoinNonce: number | null;
  onMediaConnected: (callId: string) => void;
  onRejoin: () => void;
  onHangUp: (callId: string) => Promise<void> | void;
  /** The media session ended by itself: the active list is fetched again. */
  onRefresh: () => void;
  /** Floating or expanded, and the floating corner. CallLayer holds it. Without it: floating, bottom right. */
  view?: CallViewState;
  onViewChange?: (action: CallViewAction) => void;
  /** An incoming or waiting ring is on screen. */
  ringing?: boolean;
}

const noop = () => {};

/**
 * The call's media dock. It uses the meetings module's session and tiles unchanged, so there is no
 * second media layer. It joins the media only for a call this tab owns, or when the user presses Rejoin.
 * The session and the audio stay here, above the portals, so changing the view never drops the media.
 */
export function CallDock(props: CallDockProps) {
  const {
    call,
    phase,
    userId,
    title,
    owned,
    audioOnly,
    rejoinNonce,
    onMediaConnected,
    onRejoin,
    onHangUp,
    onRefresh,
    view = INITIAL_CALL_VIEW,
    onViewChange = noop,
    ringing = false,
  } = props;
  const people = useCallPeople();
  const callChat = useOpenCallConversation(call.conversationId);
  const bottomInset = useCallWindowBottomInset();
  const detail = useMeetingDetail(call.meetingId);
  const session = useMeetingSession(detail.data, userId);
  const cameraOn = !audioOnly && call.mediaKind === 'video';
  const autoJoinedFor = useRef<string | null>(null);
  const handledNonce = useRef<number | null>(null);
  const wasConnected = useRef(false);
  const now = useNow();
  const stage = useStageViewState();
  const inline = useInlineError();
  const moduleArea = useCallStageHost();
  const wide = useMediaQuery('(min-width: 768px)');

  // R2 and R6: the owning tab joins once per call, when the meeting detail has loaded.
  const joinSession = session.join;
  const sessionPhase = session.phase;
  useEffect(() => {
    if (!owned || phase !== 'connecting' || !detail.data || sessionPhase !== 'idle') return;
    if (autoJoinedFor.current === call.id) return;
    autoJoinedFor.current = call.id;
    void joinSession({ micOn: true, cameraOn });
  }, [owned, phase, detail.data, sessionPhase, call.id, cameraOn, joinSession]);

  // R3: Rejoin joins the media directly. The meeting participant is already admitted, so no accept.
  useEffect(() => {
    if (rejoinNonce === null || rejoinNonce === handledNonce.current) return;
    if (!detail.data || sessionPhase !== 'idle') return;
    handledNonce.current = rejoinNonce;
    void joinSession({ micOn: true, cameraOn });
  }, [rejoinNonce, detail.data, sessionPhase, cameraOn, joinSession]);

  useEffect(() => {
    if (sessionPhase === 'connected') {
      wasConnected.current = true;
      onMediaConnected(call.id);
    } else if (wasConnected.current) {
      wasConnected.current = false;
      onRefresh();
    }
  }, [sessionPhase, call.id, onMediaConnected, onRefresh]);

  const hangUp = async () => {
    await onHangUp(call.id);
    await session.leave();
  };

  const snapshot = session.snapshot;
  const media = session.session;
  if (sessionPhase !== 'connected' || !snapshot || !media) {
    const waiting = phase === 'connecting' || sessionPhase === 'joining' || sessionPhase === 'waiting';
    return (
      <section aria-label="Call" style={bottomInset > 0 ? { bottom: bottomInset } : undefined} className="fixed bottom-4 right-4 z-40 flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-full border border-border bg-card px-4 py-2 shadow-lg">
        {waiting ? (
          <span className="text-sm text-muted-foreground">Connecting…</span>
        ) : (
          <>
            <span className="truncate text-sm text-foreground">You&apos;re in a call with {title}</span>
            <Button size="sm" aria-label="Rejoin call" onClick={onRejoin}>
              Rejoin
            </Button>
          </>
        )}
        <Button variant="destructive" size="sm" aria-label="Hang up" onClick={() => void hangUp()}>
          <PhoneOff className="h-3.5 w-3.5" />
          Hang up
        </Button>
        {session.errorMessage && <span className="sr-only">{session.errorMessage}</span>}
      </section>
    );
  }

  const local = snapshot.participants.find((p) => p.isLocal);
  const micOn = local?.micOn ?? false;
  const camOn = local?.cameraOn ?? false;
  const answeredMs = call.answeredAt ? now - Date.parse(call.answeredAt) : 0;
  const attempt = (run: () => Promise<void>) => {
    run().catch(() => inline.report(DEVICE_CHANGE_FAILED));
  };
  const bar: CallBarState = {
    media,
    videoCall: call.mediaKind === 'video',
    micOn,
    camOn,
    sharing: local?.screenSharing ?? false,
    notice: inline.message ?? session.errorMessage,
    onError: inline.report,
    onToggleMic: () => attempt(() => media.setMicrophone(!micOn)),
    onToggleCamera: () => attempt(() => media.setCamera(!camOn)),
    onToggleShare: () => attempt(() => media.setScreenShare(!(local?.screenSharing ?? false))),
    onReact: (reaction: MeetingReaction) => attempt(() => media.sendReaction(reaction)),
    onHangUp: () => void hangUp(),
  };

  // A participant with no profile (outside the org, not yet cached) is not shown, as before.
  const shownParticipants = snapshot.participants.filter((p) => people.userOf(p.userId) !== null);
  const shown = { ...snapshot, participants: shownParticipants };
  const profileOf = (userId: string): UserProfile => people.userOf(userId) as UserProfile;

  const elapsed = formatCallDuration(answeredMs);
  const expanded = view.mode === 'expanded';
  const body = typeof document === 'undefined' ? null : document.body;
  // Wide screens show the expanded view in the module area; narrow ones and the docs viewer use the window.
  const inModuleArea = expanded && wide && moduleArea !== null;
  const target = inModuleArea ? moduleArea : body;

  const content = expanded ? (
    <CallFullView
      title={title}
      elapsed={elapsed}
      snapshot={shown}
      userOf={profileOf}
      stage={stage.view}
      onStageChange={stage.setView}
      bar={bar}
      onMinimize={() => onViewChange({ type: 'minimize' })}
      onOpenChat={callChat.canOpenChat ? callChat.openChat : undefined}
      placement={inModuleArea ? 'host' : 'body'}
      ringing={ringing}
    />
  ) : (
    <CallFloatingWindow
      title={title}
      elapsed={elapsed}
      corner={view.corner}
      snapshot={shown}
      userOf={profileOf}
      stage={stage.view}
      onStageChange={stage.setView}
      bar={bar}
      onCorner={(corner) => onViewChange({ type: 'corner', corner })}
      onExpand={() => onViewChange({ type: 'expand' })}
      onOpenChat={
        callChat.canOpenChat && !callChat.chatShowsConversation ? callChat.openChat : undefined
      }
    />
  );

  return (
    <>
      <StageAudio session={media} />
      {target && createPortal(content, target)}
    </>
  );
}
