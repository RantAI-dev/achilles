import React from 'react';
import { Button } from '../../components/ui/button';
import type { RecordingConsentControlsState } from './state/useRecordingConsentSend';

/** Shown under the stage only while the recorder enforces consent. */
export const RecordingConsentControls: React.FC<{ controls?: RecordingConsentControlsState }> = ({ controls }) => {
  if (!controls) return null;
  const { canWithdraw, isWithdrawing, withdrawFailure, notStored, isStoring, withdraw, retryStay } = controls;
  if (!canWithdraw && !notStored && !withdrawFailure) return null;

  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2 text-xs">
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
