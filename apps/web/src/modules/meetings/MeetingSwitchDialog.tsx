import React, { useRef } from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Button } from '../../components/ui/button';

export interface MeetingSwitchDialogProps {
  /** The meeting the person is currently in. */
  currentTitle: string;
  onStay: () => void;
  onLeave: () => void;
}

/** Asks before a live meeting is left for another one picked elsewhere. */
export const MeetingSwitchDialog: React.FC<MeetingSwitchDialogProps> = ({
  currentTitle,
  onStay,
  onLeave,
}) => {
  const stayRef = useRef<HTMLButtonElement | null>(null);
  return (
    <BaseDialog.Root open modal disablePointerDismissal onOpenChange={() => {}}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px]" />
        <BaseDialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center px-4 py-6">
          <BaseDialog.Popup
            role="alertdialog"
            initialFocus={() => stayRef.current}
            className="relative w-full max-w-md rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none"
          >
            <div className="px-5 py-4">
              <BaseDialog.Title className="text-base font-semibold tracking-tight text-foreground">
                Leave {currentTitle}?
              </BaseDialog.Title>
              <BaseDialog.Description render={<div />} className="mt-2 text-sm text-muted-foreground">
                <p>
                  You are currently in {currentTitle}. Leaving it will end your part in that meeting,
                  and the other meeting will open instead.
                </p>
              </BaseDialog.Description>
            </div>
            <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
              <Button ref={stayRef} type="button" variant="outline" size="sm" onClick={onStay}>
                Stay
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={onLeave}
              >
                Leave
              </Button>
            </div>
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
};
