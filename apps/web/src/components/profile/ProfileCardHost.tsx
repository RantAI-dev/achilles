import React from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Popover } from '@base-ui/react/popover';
import { ProfileCard } from './ProfileCard';
import { useProfileCardStore } from './profileCardStore';

// Motion is 150 ms ease-out from 0.97 and opacity 0. `motion-reduce` snaps it instead.
const ENTER =
  'transition-[transform,opacity] duration-150 ease-out motion-reduce:transition-none data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]';

const POPOVER_POPUP = `rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] ${ENTER}`;
const DIALOG_POPUP = `rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none origin-center ${ENTER}`;

/**
 * Renders the open profile card. Anchored to the element that opened it, it is a popover; without
 * an anchor it is centred. Escape and an outside click close both.
 */
export const ProfileCardHost: React.FC = () => {
  const userId = useProfileCardStore((s) => s.userId);
  const anchor = useProfileCardStore((s) => s.anchor);
  const close = useProfileCardStore((s) => s.close);
  if (!userId) return null;

  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };

  if (anchor) {
    return (
      <Popover.Root open onOpenChange={onOpenChange}>
        <Popover.Portal>
          <Popover.Positioner anchor={anchor} side="bottom" align="start" sideOffset={8} collisionPadding={12} className="z-50">
            <Popover.Popup className={POPOVER_POPUP}>
              <ProfileCard userId={userId} onClose={close} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    );
  }

  return (
    <BaseDialog.Root open onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/35 transition-opacity duration-150 ease-out motion-reduce:transition-none data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <BaseDialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <BaseDialog.Popup aria-label="Profile" className={DIALOG_POPUP}>
            <ProfileCard userId={userId} onClose={close} />
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
};
