import React, { useLayoutEffect, useRef, useState } from 'react';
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
 * recorder leaves the person out, the page behind it stays in use, because the devices may be used: the notice then
 * takes no focus, and `role="alert"` has it read out instead.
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
  const leaveRef = useRef<HTMLButtonElement | null>(null);
  const focused = useRef<'leave' | 'stay' | null>(null);
  const cameFrom = useRef<Element | null>(null);
  const [pending, setPending] = useState(false);
  const open = prompt !== null;
  const recordingKey = prompt?.recordingId ?? '';
  const lastRecordingKey = useRef(recordingKey);
  const keyOrigin = useRef<string | null>(null);
  const skipNextClick = useRef(false);

  useLayoutEffect(() => {
    if (open) focused.current = null;
  }, [open]);

  // Keyed buttons remount when the recording changes or gains a name; keep keyboard focus on the same choice.
  useLayoutEffect(() => {
    if (lastRecordingKey.current === recordingKey) return;
    lastRecordingKey.current = recordingKey;
    if (!open || !focused.current) return;
    const button = focused.current === 'leave' ? leaveRef.current : stayRef.current;
    button?.focus();
  }, [open, recordingKey]);

  // The two forms of the notice are two dialogs: the next one starts where the focus was in the one before.
  const startFocus = () => {
    const { activeElement, body } = document;
    const button = focused.current === 'leave' ? leaveRef.current : stayRef.current;
    if (!leftOut) {
      cameFrom.current = focused.current || activeElement === body ? null : activeElement;
      return button;
    }
    // Base UI has given the focus back by now, if the element that had it can still take it.
    if (focused.current && activeElement !== cameFrom.current) return button;
    focused.current = null;
    return false;
  };

  const run = async (action: () => Promise<void> | void) => {
    if (pending || busy) return;
    setPending(true);
    try {
      await action();
    } finally {
      setPending(false);
    }
  };

  const onChoiceKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    keyOrigin.current = recordingKey;
    skipNextClick.current = false;
  };

  const onChoiceKeyUp = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    const fromOther = keyOrigin.current !== null && keyOrigin.current !== recordingKey;
    keyOrigin.current = null;
    if (fromOther) {
      event.preventDefault();
      skipNextClick.current = true;
    }
  };

  const onChoiceClick = (action: () => Promise<void> | void) => {
    if (skipNextClick.current) {
      skipNextClick.current = false;
      return;
    }
    void run(action);
  };

  const disabled = pending || busy;
  const devices = prompt ? deviceCopy(prompt) : null;
  const leftOut = Boolean(prompt?.leftOutUntilStay);

  return (
    // The key gives each form of the notice its own start, so the one that keeps the devices off takes the focus.
    <BaseDialog.Root key={leftOut ? 'beside' : 'modal'} open={open} modal={!leftOut} disablePointerDismissal onOpenChange={() => {}}>
      <BaseDialog.Portal container={container ?? undefined}>
        {!leftOut && <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px]" />}
        <BaseDialog.Viewport
          className={cn(
            'fixed inset-0 z-50 flex justify-center px-4',
            // At the top, and never as low as the bar with the microphone and camera buttons.
            leftOut ? 'pointer-events-none items-start pt-16' : 'items-center overflow-y-auto py-6'
          )}
        >
          <BaseDialog.Popup
            role="alertdialog"
            initialFocus={startFocus}
            onFocus={(event) => { focused.current = leaveRef.current?.contains(event.target) ? 'leave' : 'stay'; }}
            onBlur={() => { if (lastRecordingKey.current === recordingKey) focused.current = null; }}
            className={cn(
              'pointer-events-auto relative w-full max-w-md rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none',
              leftOut && 'flex max-h-[calc(100dvh-14rem)] flex-col'
            )}
          >
            <div role={leftOut ? 'alert' : undefined} className={cn('px-5 py-4', leftOut && 'min-h-0 overflow-y-auto')}>
              <BaseDialog.Title className="text-base font-semibold tracking-tight text-foreground">
                This meeting is being recorded
              </BaseDialog.Title>
              <BaseDialog.Description render={<div />} className="mt-2 space-y-2 text-sm text-muted-foreground">
                <p>
                  {leftOut
                    ? 'By choosing Stay, you agree to be recorded.'
                    : 'By staying in this meeting, you agree to be recorded.'}
                </p>
                <p>If you stay, you are recorded until you leave or the recording ends.</p>
                <p>
                  {leftOut
                    ? 'The others in the meeting can hear and see you. You are not in the recording until you choose Stay.'
                    : 'Your microphone, camera and screen share are off until you choose Stay.'}
                </p>
                {afterWithdrawal && <p>What was recorded before you withdrew stays in the recording.</p>}
                {devices && <p>{devices}</p>}
                {prompt?.screenShareStopped && (
                  <p>Your screen share was stopped and will need to be started again.</p>
                )}
              </BaseDialog.Description>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-border px-5 py-4">
              <Button
                key={`leave:${recordingKey}`}
                ref={leaveRef}
                type="button"
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={disabled}
                onKeyDown={onChoiceKeyDown}
                onKeyUp={onChoiceKeyUp}
                onClick={() => onChoiceClick(onLeave)}
              >
                Leave
              </Button>
              <Button
                key={`stay:${recordingKey}`}
                ref={stayRef}
                type="button"
                variant="default"
                size="sm"
                disabled={disabled}
                onKeyDown={onChoiceKeyDown}
                onKeyUp={onChoiceKeyUp}
                onClick={() => onChoiceClick(onStay)}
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
