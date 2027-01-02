import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import NumberFlow from '@number-flow/react';
import { contentWidth, controlBarTier, type ControlBarTier } from './controlBarFit';
import { ChevronUp, CircleDot, Film, Hand, LogIn, Maximize2, MessageSquare, Minimize2, MonitorUp, NotebookText, PhoneOff, Square, Users } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import type { MeetingReaction } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useElementSize } from './stage/useElementSize';
import { useAchilles } from '../../store/AchillesContext';
import { HostMenu, showsHostMenu, type MeetingHostActions } from './HostMenu';
import { MeetingBarMore } from './MeetingBarMore';
import { MeetingBarTitle } from './MeetingBarTitle';
import { formatMeetingChatUnreadBadge, meetingChatButtonLabel } from './chat/meetingChatSeen';
import { useDeviceChoice } from './state/deviceChoice';
import { describeMeeting } from './state/meetingPresentation';
import { preJoinParticipantCount } from './state/participantStatus';
import type { MeetingPanel } from './MeetingSidePanel';
import type { MeetingSessionState } from './state/useMeetingSession';
import { ControlButton, controlButtonClass } from './stage/controls/ControlButton';
import { DeviceToggleButton } from './stage/controls/DeviceToggleButton';
import { LayoutMenu } from './stage/controls/LayoutMenu';
import { ReactionPicker } from './stage/controls/ReactionPicker';
import type { StageViewState } from './stage/stageLayout';
import type { FullscreenControl } from './stage/useFullscreen';

export interface MeetingControlBarProps {
  meeting: MeetingDetail;
  sessionState: MeetingSessionState;
  /** The stage layout. The Layout menu shows only when both view and onViewChange are given. */
  view?: StageViewState;
  onViewChange?: (next: StageViewState) => void;
  /** Adds "Picture in picture" to the layout menu. */
  onPictureInPicture?: () => void;
  /** Adds the More menu's Add people item; omitted for calls. */
  onAddPeople?: () => void;
  isHost?: boolean;
  host?: MeetingHostActions;
  /** The open side panel. The Participants and Notes buttons show only when onPanelChange is given. */
  panel?: MeetingPanel | null;
  onPanelChange?: (panel: MeetingPanel | null) => void;
  /** Unread meeting chat messages; the Chat button carries the count while there are any. */
  unreadCount?: number;
  notesAvailable?: boolean;
  /** Whether capture may start here (`meetings.recording`); Stop stays available when it turns off. */
  canRecord?: boolean;
  recordingActive?: boolean;
  recordingStatus?: 'starting' | 'recording' | 'stopping' | null;
  /** True while the server has stopped the recording but the LiveKit flag still lags; replaces Start with a disabled Saving control. */
  recordingFinishing?: boolean;
  recordingStarting?: boolean;
  recordingStopping?: boolean;
  onStartRecording?: () => void;
  onStopRecording?: () => void;
  fullscreen?: FullscreenControl;
  /** False hides the bar (idle in fullscreen). Hidden controls stay in the tab order. */
  controlsVisible?: boolean;
  /** True when the call's phone top row shows Participants and the host's controls (MeetingPhoneCallTop). */
  phoneTopRow?: boolean;
}

const DEVICE_ERROR_MS = 4000;

/**
 * The meeting control bar on the dark stage, in three zones (Google Meet): title and clock on the
 * left; mic, camera, share, react, raise hand, layout, fullscreen and Leave in the centre; the
 * participants, notes and host menu on the right. The tier (controlBarFit) keeps one row at any
 * width the compact centre fits: words beside icons first, then icons only, then More.
 */
export const MeetingControlBar: React.FC<MeetingControlBarProps> = ({
  meeting,
  sessionState,
  view,
  onViewChange,
  onPictureInPicture,
  onAddPeople,
  isHost = false,
  host,
  panel = null,
  onPanelChange,
  unreadCount = 0,
  notesAvailable = false,
  canRecord = false,
  recordingActive = false,
  recordingStatus = null,
  recordingFinishing = false,
  recordingStarting = false,
  recordingStopping = false,
  onStartRecording,
  onStopRecording,
  fullscreen,
  controlsVisible = true,
  phoneTopRow = false,
}) => {
  const { phase, session, snapshot, join, leave } = sessionState;
  const { showToast } = useAchilles();
  const wideViewport = useMediaQuery('(min-width: 640px)');
  // The bar's own width decides, because the stage shares the row with the side panel. Its tier
  // (controlBarFit) is computed below, once which centre buttons render is known.
  const bar = useElementSize<HTMLDivElement>();
  const center = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState({
    sig: '',
    labelSig: '',
    wideCount: 0,
    tier: '' as ControlBarTier | '',
    left: 0,
    labeled: 0,
    icon: 0,
    more: 0,
    side: 0,
  });
  const { deviceChoice } = sessionState;
  const { micOn: preMicOn, cameraOn: preCamOn } = useDeviceChoice(deviceChoice);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  useEffect(() => {
    if (!deviceError) return;
    const timer = setTimeout(() => setDeviceError(null), DEVICE_ERROR_MS);
    return () => clearTimeout(timer);
  }, [deviceError]);

  // Media toggles can fail (a cancelled screen picker rejects in Door 2). The button state comes
  // from the session snapshot, so a failure leaves it truthful; the toast is plain text, never
  // the error.
  const notifyMediaFailure = (message: string) => {
    showToast(message, undefined, 'info');
  };

  const localParticipant = snapshot?.participants.find((p) => p.isLocal);
  const isConnected = phase === 'connected' && Boolean(session);
  const micOn = isConnected ? (localParticipant?.micOn ?? false) : preMicOn;
  const cameraOn = isConnected ? (localParticipant?.cameraOn ?? false) : preCamOn;
  const screenSharing = localParticipant?.screenSharing ?? false;
  const handRaised = localParticipant?.handRaised ?? false;
  const presentation = describeMeeting(meeting, { joinRefused: sessionState.joinRefused ?? false });
  // A connected person never loses controls because of the cached schedule state.
  const showMedia = isConnected || presentation.canJoin;
  const hostMenu = host && showsHostMenu(meeting, isHost, { joinRefused: sessionState.joinRefused ?? false, connected: isConnected }) ? host : null;

  const participantCount = isConnected
    ? (snapshot?.participants.length ?? 0)
    : preJoinParticipantCount(meeting);
  const chatBadge = formatMeetingChatUnreadBadge(unreadCount);

  const handleToggleMic = async () => {
    if (isConnected && session) {
      try {
        await session.setMicrophone(!micOn);
      } catch {
        notifyMediaFailure('Could not update your microphone');
      }
    } else {
      deviceChoice?.choose({ micOn: !deviceChoice.micOn });
    }
  };

  const handleToggleCam = async () => {
    if (isConnected && session) {
      try {
        await session.setCamera(!cameraOn);
      } catch {
        notifyMediaFailure('Could not update your camera');
      }
    } else {
      deviceChoice?.choose({ cameraOn: !deviceChoice.cameraOn });
    }
  };

  const handleToggleScreen = async () => {
    if (!session) return;
    try {
      await session.setScreenShare(!screenSharing);
    } catch {
      notifyMediaFailure('Could not share your screen');
    }
  };

  const handleToggleHand = async () => {
    if (!session) return;
    try {
      await session.setHandRaised(!handRaised);
    } catch {
      notifyMediaFailure('Could not update your hand');
    }
  };

  const handleReact = async (reaction: MeetingReaction) => {
    if (!session) return;
    try {
      await session.sendReaction(reaction);
    } catch {
      notifyMediaFailure('Could not send your reaction');
    }
  };

  const togglePanel = (next: MeetingPanel) => onPanelChange?.(panel === next ? null : next);
  const phonePanels = [
    ...(meeting.kind !== 'call' ? [{ key: 'chat', label: chatBadge ? `Chat (${chatBadge})` : 'Chat', icon: MessageSquare, onClick: () => togglePanel('chat') }] : []),
    ...(notesAvailable ? [{ key: 'notes', label: 'Notes', icon: NotebookText, onClick: () => togglePanel('notes') }] : []),
    ...(meeting.kind !== 'call' ? [{ key: 'recordings', label: 'Recordings', icon: Film, onClick: () => togglePanel('recordings') }] : []),
  ];

  // Recording capture is the host's alone, on a live non-call meeting. Starting needs the
  // capability; stopping stays available while active even if the capability turned off.
  const recordingGate = isHost && isConnected && meeting.status === 'live' && meeting.kind !== 'call';
  const showStartRecording = recordingGate && !recordingActive && !recordingFinishing && canRecord && Boolean(onStartRecording);
  const showSavingRecording = recordingGate && !recordingActive && recordingFinishing && canRecord && Boolean(onStartRecording);
  const showStopRecording = recordingGate && recordingActive && Boolean(onStopRecording);
  const stopDisabled = recordingStopping || recordingStatus === 'stopping';

  // Which centre buttons render decides which measured widths still describe this centre: a
  // recording starting or ending swaps Record for the longer Stop recording, so it re-measures.
  // Label-only changes (hand, recording starting/stopping) and mic/camera toggles change no
  // centre width in the icon/more tiers, so they stay out of the button-set signature: resetting
  // the widths for them would unmount MeetingBarMore and drop focus while its menu is open.
  const centerSig = [
    isConnected ? 'live' : 'idle',
    showMedia ? 'media' : '',
    isConnected && !screenSharing ? 'share' : '',
    showStopRecording ? 'stop' : showSavingRecording ? 'saving' : showStartRecording ? 'start' : '',
    view && onViewChange ? 'layout' : '',
    fullscreen?.supported ? 'full' : '',
    hostMenu ? 'host' : '',
    !isConnected && phase !== 'waiting' && presentation.canJoin ? 'join' : '',
  ].join('|');
  const labelSig = [handRaised ? 'lower' : 'raise', recordingStarting ? 'starting' : '', stopDisabled ? 'stopping' : ''].join('|');
  // Buttons in the wide centre fragment (react + hand always while connected). While already in
  // a compact tier, the remembered widths are kept unless this count drops, when a wider tier
  // might fit again; keeping them keeps MeetingBarMore mounted and focus where it is.
  const wideButtonCount = isConnected
    ? 2 +
      (isConnected && !screenSharing ? 1 : 0) +
      (showStopRecording || showSavingRecording || showStartRecording ? 1 : 0) +
      (view && onViewChange ? 1 : 0) +
      (fullscreen?.supported ? 1 : 0)
    : 0;
  const wasCompactTier = measured.tier === 'more' || measured.tier === 'more-compact' || measured.tier === 'narrow';
  const keepRemembered = measured.sig === centerSig || (wasCompactTier && wideButtonCount >= measured.wideCount);
  const widths =
    measured.sig === centerSig || keepRemembered
      ? measured
      : wasCompactTier && wideButtonCount < measured.wideCount
        ? { left: measured.left, labeled: 0, icon: 0, more: measured.more, side: measured.side }
        : { left: measured.left, labeled: 0, icon: 0, more: 0, side: measured.side };
  const tier: ControlBarTier =
    bar.size.width > 0 ? controlBarTier(bar.size.width, widths) : wideViewport ? 'labeled' : 'more';
  const wide = tier === 'labeled' || tier === 'icon';
  const showLabels = tier === 'labeled';
  const narrow = tier === 'narrow';
  const hideTitle = narrow || tier === 'more-compact';
  // Remember each tier's centre width as it renders: the labelled width cannot be measured while
  // icon-only, and the tier choice must not change what it measures next. The equal-state guard
  // keeps a settled bar from re-rendering.
  useLayoutEffect(() => {
    const centerW = contentWidth(center.current);
    // The title's gaps are 12 px (gap-3); contentWidth counts the bar's 8 px, so add the difference.
    const leftW = titleRef.current ? contentWidth(titleRef.current) + 8 : 0;
    setMeasured((prev) => {
      const compactBefore = prev.tier === 'more' || prev.tier === 'more-compact' || prev.tier === 'narrow';
      const keepWidths = prev.sig === centerSig || (compactBefore && wideButtonCount >= prev.wideCount);
      const next = {
        sig: centerSig,
        labelSig,
        wideCount: wideButtonCount,
        tier,
        left: Math.max(prev.left, leftW),
        labeled: tier === 'labeled' ? centerW : keepWidths ? prev.labeled : 0,
        icon: tier === 'icon' ? centerW : keepWidths ? prev.icon : 0,
        more: tier === 'more' || tier === 'more-compact' || tier === 'narrow' ? centerW : keepWidths ? prev.more : 0,
        side: contentWidth(right.current),
      };
      return next.sig === prev.sig &&
        next.labelSig === prev.labelSig &&
        next.wideCount === prev.wideCount &&
        next.tier === prev.tier &&
        next.left === prev.left &&
        next.labeled === prev.labeled &&
        next.icon === prev.icon &&
        next.more === prev.more &&
        next.side === prev.side
        ? prev
        : next;
    });
  });

  // While you present, the stage card holds "Stop sharing"; a second one here would be a duplicate.
  const shareAction = isConnected && !screenSharing ? () => void handleToggleScreen() : undefined;
  const leaveGroup = (
    <div className="inline-flex items-center gap-0.5">
      <ControlButton
        icon={PhoneOff}
        label="Leave"
        labelVisible={showLabels}
        aria-label="Leave meeting"
        danger
        className={showLabels ? 'min-w-14' : undefined}
        joined={hostMenu ? 'start' : null}
        onClick={() => void leave()}
      />
      {hostMenu && (
        <MenuRoot>
          <MenuTrigger aria-label="Leave options" className={controlButtonClass({ danger: true, joined: 'end' })}>
            <ChevronUp aria-hidden="true" className="h-4 w-4" />
          </MenuTrigger>
          <MenuContent aria-label="Leave options" side="top" align="end">
            <MenuItem destructive disabled={hostMenu.isBusy} onClick={hostMenu.onEndForAll}>
              End meeting for all
            </MenuItem>
          </MenuContent>
        </MenuRoot>
      )}
    </div>
  );

  return (
    <div
      ref={bar.ref}
      data-controls
      className={cn(
        narrow ? 'flex-wrap justify-center gap-y-2' : 'justify-between',
        '@container relative flex items-center gap-2 bg-zinc-950 px-4 py-3 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))]',
        'transition-opacity duration-200 motion-reduce:transition-none',
        !controlsVisible && 'pointer-events-none opacity-0'
      )}
    >
      {deviceError && (
        <p
          role="status"
          className="absolute -top-9 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 shadow-lg"
        >
          {deviceError}
        </p>
      )}

      <div className={cn('min-w-0 flex-1 basis-0 justify-start', hideTitle ? 'hidden' : 'flex')}>
        <MeetingBarTitle count={participantCount} titleRef={titleRef} />
      </div>

      <div ref={center} className="flex shrink-0 items-center justify-center gap-2">
        {showMedia && (
          <DeviceToggleButton
            kind="microphone"
            on={micOn}
            onToggle={() => void handleToggleMic()}
            session={isConnected ? session : null}
            onError={setDeviceError}
            labelVisible={showLabels}
            ariaLabel={micOn ? 'Turn off microphone' : 'Turn on microphone'}
          />
        )}
        {showMedia && (
          <DeviceToggleButton
            kind="camera"
            on={cameraOn}
            onToggle={() => void handleToggleCam()}
            session={isConnected ? session : null}
            onError={setDeviceError}
            labelVisible={showLabels}
            ariaLabel={cameraOn ? 'Turn off camera' : 'Turn on camera'}
          />
        )}

        {isConnected && wide && (
          <>
            {shareAction && (
              <ControlButton icon={MonitorUp} label="Share screen" labelVisible={showLabels} aria-label="Share screen" onClick={shareAction} />
            )}
            {showStartRecording && (
              <ControlButton
                icon={CircleDot}
                label={recordingStarting ? 'Starting...' : 'Record'}
                labelVisible={showLabels}
                aria-label="Start recording"
                disabled={recordingStarting}
                onClick={onStartRecording}
              />
            )}
            {showSavingRecording && (
              <ControlButton icon={CircleDot} label="Saving recording…" labelVisible={showLabels} aria-label="Saving recording…" disabled />
            )}
            {showStopRecording && (
              <ControlButton
                icon={Square}
                label={stopDisabled ? 'Stopping...' : 'Stop recording'}
                labelVisible={showLabels}
                aria-label={stopDisabled ? 'Stopping recording' : 'Stop recording'}
                danger
                disabled={stopDisabled}
                onClick={onStopRecording}
              />
            )}
            <ReactionPicker onReact={(reaction) => void handleReact(reaction)} labelVisible={showLabels} />
            <ControlButton
              icon={Hand}
              label={handRaised ? 'Lower hand' : 'Raise hand'}
              labelVisible={showLabels}
              aria-label={handRaised ? 'Lower hand' : 'Raise hand'}
              active={handRaised}
              onClick={() => void handleToggleHand()}
            />
            {view && onViewChange && (
              <LayoutMenu view={view} onViewChange={onViewChange} onPictureInPicture={onPictureInPicture} labelVisible={showLabels} />
            )}
            {fullscreen?.supported && (
              <ControlButton
                icon={fullscreen.isFullscreen ? Minimize2 : Maximize2}
                aria-label={fullscreen.isFullscreen ? 'Exit full screen' : 'Enter full screen'}
                onClick={() => void fullscreen.toggle()}
              />
            )}
          </>
        )}

        {isConnected && !wide && (
          <MeetingBarMore
            onShare={shareAction}
            handRaised={handRaised}
            onRaiseHand={() => void handleToggleHand()}
            onAddPeople={onAddPeople}
            onReact={(reaction) => void handleReact(reaction)}
            onStartRecording={showStartRecording ? onStartRecording : undefined}
            onStopRecording={showStopRecording ? onStopRecording : undefined}
            recordingFinishing={showSavingRecording}
            recordingStopping={stopDisabled}
            recordingStarting={recordingStarting}
            view={view}
            onViewChange={onViewChange}
            onPictureInPicture={onPictureInPicture}
            fullscreen={fullscreen}
            panels={phoneTopRow && onPanelChange ? phonePanels : undefined}
            chatUnread={phoneTopRow && meeting.kind !== 'call' ? unreadCount : 0}
          />
        )}

        {isConnected && leaveGroup}

        {!isConnected && phase !== 'waiting' && presentation.canJoin && (
          <Button
            type="button"
            variant="default"
            size="md"
            disabled={phase === 'joining'}
            aria-label="Join meeting"
            onClick={() => void join({ micOn: preMicOn, cameraOn: preCamOn })}
          >
            <LogIn className="h-4 w-4" />
            <span>{phase === 'joining' ? 'Joining...' : 'Join meeting'}</span>
          </Button>
        )}
      </div>

      {/* No min-w-0: the right zone never shrinks under its buttons, so it cannot cover Leave. */}
      {/* On a phone Participants and host controls sit in the call's top row, the rest in More. A
          narrow bar on a wider screen has no top row, so it keeps them on a second row instead. */}
      <div ref={right} className={cn('flex items-center gap-2', phoneTopRow && isConnected ? 'hidden' : narrow ? 'basis-full justify-center' : 'flex-1 basis-0 justify-end')}>
        {onPanelChange && (
          <button
            type="button"
            aria-label="Participants"
            aria-pressed={panel === 'participants'}
            data-meeting-panel-button="participants"
            onClick={() => togglePanel('participants')}
            className={controlButtonClass({ label: true, active: panel === 'participants' })}
          >
            <Users aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
            <NumberFlow value={participantCount} className="tabular-nums" />
          </button>
        )}
        {onPanelChange && meeting.kind !== 'call' && (
          <span className="relative inline-flex">
            <ControlButton
              icon={MessageSquare}
              aria-label={meetingChatButtonLabel(unreadCount)}
              aria-pressed={panel === 'chat'}
              active={panel === 'chat'}
              data-meeting-panel-button="chat"
              onClick={() => togglePanel('chat')}
            />
            {chatBadge && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-badge px-1 text-[11px] font-semibold tabular-nums text-badge-foreground ring-2 ring-zinc-950"
              >
                {chatBadge}
              </span>
            )}
          </span>
        )}
        {onPanelChange && notesAvailable && (
          <ControlButton
            icon={NotebookText}
            aria-label="Notes"
            aria-pressed={panel === 'notes'}
            active={panel === 'notes'}
            data-meeting-panel-button="notes"
            onClick={() => togglePanel('notes')}
          />
        )}
        {onPanelChange && meeting.kind !== 'call' && (
          <ControlButton
            icon={Film}
            aria-label="Recordings"
            aria-pressed={panel === 'recordings'}
            active={panel === 'recordings'}
            data-meeting-panel-button="recordings"
            onClick={() => togglePanel('recordings')}
          />
        )}
        {hostMenu && <HostMenu meeting={meeting} host={hostMenu} />}
      </div>
    </div>
  );
};
