import React from 'react';
import { Drawer } from 'vaul';
import type { RoomResponse } from '../../api/clients/calendar';
import { ignoreTapsAbove } from '../../lib/ignoreTapsAbove';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { BusyPopoverBody } from './BusyPopoverBody';
import type { CalendarBusyBlock, CalendarViewEvent } from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { SurfaceCloseContext } from './surfaceClose';

export type PhoneSheetItem = { kind: 'event'; event: CalendarViewEvent } | { kind: 'busy'; busy: CalendarBusyBlock };

interface PhoneEventSheetProps {
  item: PhoneSheetItem | null;
  timeZone: string;
  roomById: ReadonlyMap<string, RoomResponse>;
  onClose: () => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

/** An event's details on a phone: a sheet from the bottom, the same details the desktop popover shows. */
export const PhoneEventSheet: React.FC<PhoneEventSheetProps> = ({ item, timeZone, roomById, onClose, onEditEvent }) => {
  // Keep the last item while the sheet slides away, so it does not empty before it leaves.
  const [shown, setShown] = React.useState(item);
  if (item && item !== shown) setShown(item);
  usePhoneBack(item !== null, onClose);
  // The sheet opens from a row, not from a drawer trigger, so it keeps that row to hand the focus back to.
  const opener = React.useRef<HTMLElement | null>(null);
  return (
    <Drawer.Root open={item !== null} onOpenChange={(open) => !open && onClose()} direction="bottom" autoFocus>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <Drawer.Content
          aria-describedby={undefined}
          onPointerDownOutside={ignoreTapsAbove}
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
            opener.current = null;
          }}
          className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] bg-background text-foreground outline-none dark:bg-popover"
        >
          <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
          <Drawer.Title className="sr-only">
            {shown?.kind === 'busy' ? 'Busy' : (shown?.event.title ?? 'Event')}
          </Drawer.Title>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pt-3 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
            <SurfaceCloseContext.Provider value={onClose}>
              {shown?.kind === 'busy' ? (
                <BusyPopoverBody busy={shown.busy} viewerTimeZone={timeZone} onClose={onClose} />
              ) : shown ? (
                <EventPopoverBody event={shown.event} roomById={roomById} onClose={onClose} onEdit={onEditEvent} />
              ) : null}
            </SurfaceCloseContext.Provider>
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
