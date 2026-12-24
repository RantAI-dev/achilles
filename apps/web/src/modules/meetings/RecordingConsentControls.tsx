import React, { useCallback, useLayoutEffect, useRef } from 'react';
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
  share_stopped: 'Your screen share was stopped and will need to be started again.',
};

function devicesBackText({ mic, camera }: DevicesBack): string {
  if (mic && camera) return 'Your microphone and camera are on again.';
  return mic ? 'Your microphone is on again.' : 'Your camera is on again.';
}

const ConsentButtons: React.FC<{ controls: RecordingConsentControlsState }> = ({ controls }) => {
  const { canWithdraw, canStay, isWithdrawing, isStoring, withdraw, stay } = controls;
  const withdrawRef = useRef<HTMLButtonElement | null>(null);
  const leftWithFocus = useRef(false);
  const stayRef = useCallback((button: HTMLButtonElement | null) => () => {
    leftWithFocus.current = button !== null && button.ownerDocument.activeElement === button;
  }, []);
  // The Stay button goes away once its answer is stored. A person who still has the focus there keeps a place to go on.
  useLayoutEffect(() => {
    if (leftWithFocus.current) withdrawRef.current?.focus();
    leftWithFocus.current = false;
  }, [canStay]);

  return (
    <div className="flex flex-wrap gap-2">
      {canStay && (
        <Button
          ref={stayRef}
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
        <Button ref={withdrawRef} type="button" variant="outline" size="sm" disabled={isWithdrawing} onClick={withdraw}>
          Withdraw consent
        </Button>
      )}
    </div>
  );
};

/** Under the stage: why a device is off or on again, and the consent controls while the recorder enforces consent. */
export const RecordingConsentControls: React.FC<{ controls?: RecordingConsentControlsState }> = ({ controls }) => {
  if (!controls) return null;
  const { canWithdraw, canStay, withdrawFailure, notStored, isStoring, roomCheck, devicesBack, retryStay } = controls;
  const line = [devicesBack && devicesBackText(devicesBack), roomCheck && ROOM_CHECK_TEXT[roomCheck]].filter(Boolean).join(' ');
  const isEmpty = !canWithdraw && !canStay && !notStored && !withdrawFailure && !line;

  return (
    <div className={cn(!isEmpty && 'flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2 text-xs')}>
      {/* Always on the page: a screen reader announces a change inside a region that it knows already. */}
      <div aria-live="polite" className={cn(!line && 'sr-only')}>
        {line && (
          <p data-testid="recording-check" className="text-foreground">
            {line}
          </p>
        )}
      </div>
      {notStored && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-foreground">
            Your answer could not be stored, so you are not being recorded.
          </p>
          {!canStay && (
            <Button type="button" variant="outline" size="sm" disabled={isStoring} onClick={retryStay}>
              Try again
            </Button>
          )}
        </div>
      )}
      {withdrawFailure && (
        <p role="alert" className="text-destructive">
          Could not withdraw your consent. Please try again.
          {withdrawFailure === 'failed' && ' Your microphone, camera and screen share were turned off.'}
        </p>
      )}
      {(canWithdraw || canStay) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {canWithdraw && (
            <p className="text-muted-foreground">
              What was recorded before you withdraw stays in the recording. The others in the meeting can still hear
              and see you.
            </p>
          )}
          <ConsentButtons controls={controls} />
        </div>
      )}
    </div>
  );
};
