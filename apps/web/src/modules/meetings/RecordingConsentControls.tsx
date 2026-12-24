import React from 'react';
import { Button } from '../../components/ui/button';
import type { RoomCheckLine } from './state/recordingRoomCheck';
import type { RecordingConsentControlsState } from './state/useRecordingConsentSend';

const ROOM_CHECK_TEXT: Record<RoomCheckLine, string> = {
  checking:
    'Checking whether this meeting is being recorded. Your microphone, camera and screen share stay off until that is known.',
  retrying:
    'Could not check whether this meeting is being recorded. Your microphone, camera and screen share stay off. Trying again.',
  failed: 'Could not check whether this meeting is being recorded, so your device stays off. Please try again.',
  share_stopped: 'Your screen share was stopped and will need to be started again.',
};

/** Under the stage: why a device is off, and the consent controls while the recorder enforces consent. */
export const RecordingConsentControls: React.FC<{ controls?: RecordingConsentControlsState }> = ({ controls }) => {
  if (!controls) return null;
  const { canWithdraw, isWithdrawing, withdrawFailure, notStored, isStoring, roomCheck, withdraw, retryStay } = controls;
  if (!canWithdraw && !notStored && !withdrawFailure && !roomCheck) return null;

  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2 text-xs">
      {roomCheck && (
        <p role="status" data-testid="recording-check" className="text-foreground">
          {ROOM_CHECK_TEXT[roomCheck]}
        </p>
      )}
      {notStored && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-foreground">
            Your answer could not be stored, so you are not being recorded.
          </p>
          <Button type="button" variant="outline" size="sm" disabled={isStoring} onClick={retryStay}>
            Try again
          </Button>
        </div>
      )}
      {withdrawFailure && (
        <p role="alert" className="text-destructive">
          Could not withdraw your consent. Please try again.
          {withdrawFailure === 'failed' && ' Your microphone, camera and screen share were turned off.'}
        </p>
      )}
      {canWithdraw && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted-foreground">
            What was recorded before you withdraw stays in the recording. Withdrawing turns off your microphone,
            camera and screen share.
          </p>
          <Button type="button" variant="outline" size="sm" disabled={isWithdrawing} onClick={withdraw}>
            Withdraw consent
          </Button>
        </div>
      )}
    </div>
  );
};
