import React, { useRef, useState } from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import { usePortalContainer } from '../../components/ui/portalContainer';
import type { RecordingConsentPrompt } from './state/useMeetingSession';

export interface RecordingConsentDialogProps {
  prompt: RecordingConsentPrompt | null;
  onStay: () => Promise<void> | void;
  onLeave: () => Promise<void> | void;
  /** External busy flag (for example a join already in flight); either button disables while set. */
  busy?: boolean;
  /** The person withdrew from this recording and is asked again. */
  afterWithdrawal?: boolean;
}

function deviceCopy(prompt: RecordingConsentPrompt): string | null {
  if (prompt.willEnableMic && prompt.willEnableCamera) {
    return 'Choosing Stay will turn on your microphone and camera according to your settings.';
  }
  if (prompt.willEnableMic) {
    return 'Choosing Stay will turn on your microphone according to your settings.';
  }
  if (prompt.willEnableCamera) {
    return 'Choosing Stay will turn on your camera according to your settings.';
  }
  return null;
}

/**
 * The non-dismissable recording notice: backdrop clicks and Escape do nothing, so the person must
 * choose Stay or Leave before any microphone, camera, or screen share reaches the recording. While the
 * recorder leaves the person out, the page behind it stays usable, because the devices may be used.
 * Portals into the fullscreen container when there is one.
 */
export const RecordingConsentDialog: React.FC<RecordingConsentDialogProps> = ({
  prompt,
  onStay,
  onLeave,
  busy = false,
  afterWithdrawal = false,
}) => {
  const container = usePortalContainer();
  const stayRef = useRef<HTMLButtonElement | null>(null);
  const [pending, setPending] = useState(false);
  const open = prompt !== null;

  const run = async (action: () => Promise<void> | void) => {
    if (pending || busy) return;
    setPending(true);
    try {
      await action();
    } finally {
      setPending(false);
    }
  };

  const disabled = pending || busy;
  const devices = prompt ? deviceCopy(prompt) : null;
  const leftOut = Boolean(prompt?.leftOutUntilStay);

  return (
    <BaseDialog.Root open={open} modal={!leftOut} disablePointerDismissal onOpenChange={() => {}}>
      <BaseDialog.Portal container={container ?? undefined}>
        {!leftOut && <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px]" />}
        <BaseDialog.Viewport
          className={cn(
            'fixed inset-0 z-50 flex items-center justify-center overflow-y-auto px-4 py-6',
            leftOut && 'pointer-events-none'
          )}
        >
          <BaseDialog.Popup
            role="alertdialog"
            initialFocus={stayRef}
            className="pointer-events-auto relative w-full max-w-md rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none"
          >
            <div className="px-5 py-4">
              <BaseDialog.Title className="text-base font-semibold tracking-tight text-foreground">
                This meeting is being recorded
              </BaseDialog.Title>
              <BaseDialog.Description className="mt-2 text-sm text-muted-foreground">
                {leftOut
                  ? 'By choosing Stay, you agree to be recorded.'
                  : 'By staying in this meeting, you agree to be recorded.'}
              </BaseDialog.Description>
              <p className="mt-2 text-sm text-muted-foreground">
                {leftOut
                  ? 'The others in the meeting can hear and see you. You are not in the recording until you choose Stay.'
                  : 'Your microphone, camera and screen share are off until you choose Stay.'}
              </p>
              {afterWithdrawal && (
                <p className="mt-2 text-sm text-muted-foreground">
                  What was recorded before you withdrew stays in the recording.
                </p>
              )}
              {devices && <p className="mt-2 text-sm text-muted-foreground">{devices}</p>}
              {prompt?.screenShareStopped && (
                <p className="mt-2 text-sm text-muted-foreground">
                  Your screen share was stopped and will need to be started again.
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={disabled}
                onClick={() => void run(onLeave)}
              >
                Leave
              </Button>
              <Button
                ref={stayRef}
                type="button"
                variant="default"
                size="sm"
                disabled={disabled}
                onClick={() => void run(onStay)}
              >
                Stay
              </Button>
            </div>
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
};
