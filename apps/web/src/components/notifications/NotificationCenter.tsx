import React, { useEffect, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Drawer } from 'vaul';
import { cn } from '../../lib/cn';
import { usePortalContainer } from '../ui/portalContainer';
import { NotificationBell } from './NotificationBell';
import { NotificationPanel, type NotificationPanelProps } from './NotificationPanel';

export interface NotificationCenterProps extends NotificationPanelProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const MOBILE_MEDIA_QUERY = '(max-width: 640px)';

function getIsNarrowViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

export const NotificationCenter: React.FC<NotificationCenterProps> = ({
  open,
  onOpenChange,
  ...panelProps
}) => {
  const [isNarrow, setIsNarrow] = useState<boolean>(getIsNarrowViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    setIsNarrow(mql.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsNarrow(event.matches);
    };
    mql.addEventListener('change', handleChange);
    return () => {
      mql.removeEventListener('change', handleChange);
    };
  }, []);

  // Inside the phone's drawer a popover would be cut off at its edge, or dead if portalled out of it.
  const inDrawer = usePortalContainer() !== null;
  const isDndActive = Boolean(panelProps.settings?.isDndActive);

  if (isNarrow || inDrawer) {
    return (
      <Drawer.Root open={open} onOpenChange={onOpenChange} direction="bottom">
        <Drawer.Trigger asChild>
          <NotificationBell
            unreadCount={panelProps.unreadCount}
            isDndActive={isDndActive}
          />
        </Drawer.Trigger>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/45" />
          <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[85vh] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-popover text-popover-foreground shadow-lg outline-none">
            <Drawer.Handle className="mx-auto mt-2.5 mb-1 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/30" />
            <Drawer.Title className="sr-only">Notifications</Drawer.Title>
            <Drawer.Description className="sr-only">
              Recent notifications and do not disturb settings
            </Drawer.Description>
            <NotificationPanel {...panelProps} />
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <NotificationBell
            unreadCount={panelProps.unreadCount}
            isDndActive={isDndActive}
          />
        }
      />
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} className="z-50">
          <Popover.Popup
            className={cn(
              'flex w-[380px] max-w-[calc(100vw-1rem)] max-h-[520px] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg outline-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-[160ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:duration-[120ms]',
              'motion-reduce:transition-opacity motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100'
            )}
          >
            <NotificationPanel {...panelProps} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
