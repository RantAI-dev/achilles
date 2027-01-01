import React, { useState } from 'react';
import type { MeetingDetail } from '../../api/clients/meetings';
import type { MediaSession, MediaSessionSnapshot } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { useMediaQuery } from '../../lib/useMediaQuery';
import type { UserProfile } from '../../types/achilles';
import { CallFloatingWindow } from '../calls/CallFloatingWindow';
import { FloatingStatusPill } from '../calls/FloatingStatusPill';
import { formatCallDuration } from '../calls/callLabels';
import { useCallWindowCorner, avoidCallCorner } from '../calls/state/callWindowCorner';
import { useCallWindowBottomInset } from '../calls/state/callWindowInset';
import type { CallCorner } from '../calls/state/callView';
import type { FloatingCallBarState } from '../calls/CallControls';
import { useNow } from '../calls/useNow';
import { RecordingConsentControls } from './RecordingConsentControls';
import { RecordingIndicator } from './RecordingIndicator';
import { DEVICE_CHANGE_FAILED } from './stage/controls/DeviceToggleButton';
import type { StageViewState } from './stage/stageLayout';
import type { EffectiveActiveRecording } from './state/recordingState';
import type { MeetingSessionPhase } from './state/useMeetingSession';
import type { RecordingConsentControlsState } from './state/useRecordingConsentSend';

export interface MeetingAwayWindowProps {
  meeting: MeetingDetail;
  phase: MeetingSessionPhase;
  snapshot: MediaSessionSnapshot | null;
  session: MediaSession | null;
  stage: StageViewState;
  onStageChange: (next: StageViewState) => void;
  userOf: (userId: string) => UserProfile;
  /** The bar's failure line or the session's error, before the host-mute line wins. */
  noticeBase: string | null;
  onError: (message: string) => void;
  effectiveRecording: EffectiveActiveRecording;
  consentControls?: RecordingConsentControlsState;
  /** When the meeting went live (or this tab connected), for the elapsed timer. */
  startedAtMs: number;
  onReturnToMeeting: () => void;
  onLeave: () => void;
}

const WAITING_TEXT: Partial<Record<MeetingSessionPhase, string>> = {
  joining: 'Joining…',
  waiting: 'Waiting to be let in',
  consent: 'Recording notice',
};

/**
 * The meeting's float while its page is hidden: the shared call window once connected, and a
 * status pill before that. The session itself never moves; only this window comes and goes.
 */
export const MeetingAwayWindow: React.FC<MeetingAwayWindowProps> = ({
  meeting,
  phase,
  snapshot,
  session,
  stage,
  onStageChange,
  userOf,
  noticeBase,
  onError,
  effectiveRecording,
  consentControls,
  startedAtMs,
  onReturnToMeeting,
  onLeave,
}) => {
  const now = useNow();
  const callCorner = useCallWindowCorner();
  const bottomInset = useCallWindowBottomInset();
  const wide = useMediaQuery('(min-width: 768px)');
  const [preferredCorner, setPreferredCorner] = useState<CallCorner>('br');
  const corner = avoidCallCorner(preferredCorner, callCorner, !wide);

  if (phase !== 'connected' || !snapshot || !session) {
    return (
      <FloatingStatusPill
        ariaLabel="Meeting"
        statusText={WAITING_TEXT[phase] ?? 'Joining…'}
        title={meeting.title}
        primary={
          <Button size="sm" onClick={onReturnToMeeting}>
            Back to meeting
          </Button>
        }
        leaveLabel="Leave meeting"
        leaveText="Leave"
        onLeave={onLeave}
        corner={corner}
        bottomInset={bottomInset}
      />
    );
  }

  const local = snapshot.participants.find((p) => p.isLocal);
  const micOn = local?.micOn ?? false;
  const camOn = local?.cameraOn ?? false;
  const attempt = (run: () => Promise<void>) => {
    run().catch(() => onError(DEVICE_CHANGE_FAILED));
  };
  const bar: FloatingCallBarState = {
    media: session,
    videoCall: true,
    micOn,
    camOn,
    notice: snapshot.mutedByHost ? 'The host muted your microphone' : noticeBase,
    onError,
    onToggleMic: () => attempt(() => session.setMicrophone(!micOn)),
    onToggleCamera: () => attempt(() => session.setCamera(!camOn)),
    onHangUp: onLeave,
  };

  return (
    <CallFloatingWindow
      title={meeting.title}
      elapsed={formatCallDuration(Math.max(0, now - startedAtMs))}
      corner={corner}
      snapshot={snapshot}
      userOf={userOf}
      stage={stage}
      onStageChange={onStageChange}
      bar={bar}
      onCorner={setPreferredCorner}
      onExpand={onReturnToMeeting}
      labels={{
        window: 'Meeting window',
        move: 'Move meeting window',
        expand: 'Back to meeting',
        leave: 'Leave meeting',
        leaveText: 'Leave',
      }}
      status={
        effectiveRecording.isActive ? <RecordingIndicator recording={effectiveRecording} /> : undefined
      }
    >
      {meeting.kind !== 'call' ? <RecordingConsentControls controls={consentControls} /> : undefined}
    </CallFloatingWindow>
  );
};
