import React, { useCallback, useLayoutEffect, useRef } from 'react';
import type { DevicesNotBack } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import type { DevicesBack, RoomCheckLine } from './state/recordingRoomCheck';
import type { RecordingConsentControlsState } from './state/useRecordingConsentSend';

const ROOM_CHECK_TEXT: Record<RoomCheckLine, string> = {
  checking:
    'Checking whether this meeting is being recorded. Your microphone, camera and screen share stay off until that is known.',
  retrying:
    'Could not check whether this meeting is being recorded. Your microphone, camera and screen share stay off. Trying again.',
  failed: 'Could not check whether this meeting is being recorded, so your device stays off. Please try again.',
  withdrawal_open:
    'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.',
  withdrawal_open_at_stop:
    'Your microphone, camera and screen share stay off until your withdrawal has reached the server or the recording has ended.',
  withdrawal_refused:
    'You can turn on your microphone, camera and screen share again once you stay in the recording or it has ended.',
  withdrawal_refused_at_stop: 'Your microphone, camera and screen share stay off until the recording has ended.',
  sending_waits: 'Your withdrawal is being stored. Nothing is sent until then.',
  share_stopped: 'Your screen share was stopped and will need to be started again.',
};

const STAY_TEXT: Record<NonNullable<RecordingConsentControlsState['stayLine']>, string> = {
  not_stored: 'Your answer could not be stored, so you are not being recorded.',
  not_confirmed: 'We could not confirm your answer. You are still in the meeting and may be recorded, but you may also be missing from the recording.',
};

const WITHDRAW_FAILURE_TEXT: Record<NonNullable<RecordingConsentControlsState['withdrawFailure']>, string> = {
  failed:
    'Could not withdraw your consent. Please try again. Your microphone, camera and screen share are not being sent.',
  unsupported:
    'Could not withdraw your consent. Your microphone, camera and screen share are not being sent. Leave the meeting if you no longer want to be recorded.',
};

function devicesBackText({ mic, camera }: DevicesBack): string {
  if (mic && camera) return 'Your microphone and camera are on again.';
  return mic ? 'Your microphone is on again.' : 'Your camera is on again.';
}

function devicesNotBackText({ mic, camera, screenShare }: DevicesNotBack): string {
  const names = [mic && 'microphone', camera && 'camera', screenShare && 'screen share'].filter(Boolean);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
  return names.length > 1
    ? `Your ${list} could not send again and were turned off. Turn them on to try again.`
    : `Your ${list} could not send again and was turned off. Turn it on to try again.`;
}

const ConsentButtons: React.FC<{ controls: RecordingConsentControlsState }> = ({ controls }) => {
  const { canWithdraw, canStay, isWithdrawing, isStoring, withdraw, stay } = controls;
  const row = useRef<HTMLDivElement | null>(null);
  const leftWithFocus = useRef(false);
  const buttonRef = useCallback((button: HTMLButtonElement | null) => () => {
    leftWithFocus.current ||= button !== null && button.ownerDocument.activeElement === button;
  }, []);
  // Each button can go away with the answer to its press. A person who still has the focus there keeps a place to go on.
  useLayoutEffect(() => {
    if (leftWithFocus.current) row.current?.querySelector('button')?.focus();
    leftWithFocus.current = false;
  }, [canStay, canWithdraw]);

  return (
    <div ref={row} className="flex flex-wrap gap-2">
      {canStay && (
        <Button
          ref={buttonRef}
          type="button"
          variant="outline"
          size="sm"
          disabled={isWithdrawing}
          // Not `disabled`, which would take the focus away from the person who has just pressed it.
          aria-disabled={isStoring || undefined}
          className="aria-disabled:cursor-default aria-disabled:opacity-50"
          onClick={isStoring ? undefined : stay}
        >
          Stay in the recording
        </Button>
      )}
      {canWithdraw && (
        <Button
          ref={buttonRef}
          type="button"
          variant="outline"
          size="sm"
          aria-disabled={isWithdrawing || undefined}
          className="aria-disabled:cursor-default aria-disabled:opacity-50"
          onClick={isWithdrawing ? undefined : withdraw}
        >
          Withdraw consent
        </Button>
      )}
    </div>
  );
};

/** Under the stage: why a device is off or on again, and the consent controls while the recorder enforces consent. */
export const RecordingConsentControls: React.FC<{ controls?: RecordingConsentControlsState }> = ({ controls }) => {
  if (!controls) return null;
  const { canWithdraw, canStay, isWithdrawing, withdrawFailure, stayLine, isStoring, roomCheck, devicesBack, devicesNotBack, retryStay } = controls;
  const line = [devicesNotBack && devicesNotBackText(devicesNotBack), devicesBack && devicesBackText(devicesBack), roomCheck && ROOM_CHECK_TEXT[roomCheck]].filter(Boolean).join(' ');
  const isEmpty = !canWithdraw && !canStay && !stayLine && !withdrawFailure && !line;

  return (
    <div className={cn(!isEmpty && 'flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2 text-xs')}>
      {/* Always on the page: a screen reader announces a change inside a region that it knows already. */}
      <div aria-live="polite" className={cn(line || withdrawFailure ? 'flex flex-col gap-2' : 'sr-only')}>
        {line && (
          <p data-testid="recording-check" className="text-foreground">
            {line}
          </p>
        )}
        {withdrawFailure && <p className="text-destructive">{WITHDRAW_FAILURE_TEXT[withdrawFailure]}</p>}
      </div>
      {stayLine && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-foreground">
            {STAY_TEXT[stayLine]}
          </p>
          {!canStay && (
            <Button type="button" variant="outline" size="sm" disabled={isStoring} onClick={retryStay}>
              Try again
            </Button>
          )}
        </div>
      )}
      {(canWithdraw || canStay) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {canWithdraw && (
            <p className="text-muted-foreground">
              What was recorded before you withdraw stays in the recording.
              {!isWithdrawing && withdrawFailure !== 'failed' && ' The others in the meeting can still hear and see you.'}
            </p>
          )}
          <ConsentButtons controls={controls} />
        </div>
      )}
    </div>
  );
};
