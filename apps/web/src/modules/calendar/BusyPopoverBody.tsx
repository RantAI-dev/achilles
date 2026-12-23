import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Lock, MessageCircle, Plus, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAccess } from '../../api/AccessProvider';
import { formatDayHeader, formatShortDate } from '../../lib/schedule';
import { instantToWallClock } from '../../lib/zonedTime';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { useActingCaller } from '../../store/useActingCaller';
import { useOpenChatDm } from '../chat/useOpenChatDm';
import { formatInstantRange, hourFloatOfWallClock, type CalendarBusyBlock } from './calendarMappers';

/** "Wed, Dec 16 · 09:00–09:30"; a block that ends the next day names that day once: "22:00 – Thu 02:00". */
export function busyWhenLabel(busy: CalendarBusyBlock, timeZone: string): string {
  const day = formatShortDate(busy.date);
  const endDate = instantToWallClock(busy.endAt, timeZone).slice(0, 10);
  if (endDate === busy.date) return `${day} · ${formatInstantRange(busy.startAt, busy.endAt, timeZone)}`;
  const [start, end] = formatInstantRange(busy.startAt, busy.endAt, timeZone).split('–');
  return `${day} · ${start} – ${formatDayHeader(endDate).weekdayShort} ${end}`;
}

interface BusyPopoverBodyProps {
  busy: CalendarBusyBlock;
  viewerTimeZone: string;
  onClose: () => void;
}

/**
 * A teammate's busy time: only that it is busy, when, and whose. From here the viewer can plan a
 * meeting with them right after it, or message them.
 */
export const BusyPopoverBody: React.FC<BusyPopoverBodyProps> = ({ busy, viewerTimeZone, onClose }) => {
  const { getUserById } = useAchilles();
  const { canAccess } = useAccess();
  const { isGuest } = useActingCaller();
  const openChatDm = useOpenChatDm();
  const owner = getUserById(busy.ownerId);
  const firstName = busy.ownerDisplayName.split(' ')[0];

  const meetAfter = () => {
    const endWall = instantToWallClock(busy.endAt, viewerTimeZone);
    onClose();
    useCalendarUiStore.getState().openCreateEventModal({
      date: endWall.slice(0, 10),
      startHour: hourFloatOfWallClock(endWall),
      attendeeIds: [busy.ownerId],
    });
  };
  const message = () => {
    onClose();
    void openChatDm(busy.ownerId, 'dm');
  };

  return (
    <>
      <div className="-mr-2 -mt-2 flex items-center gap-1.5">
        {/* Close comes first so focus lands on it, and sits last on screen. */}
        <Tooltip content="Close">
          <Popover.Close
            aria-label="Close availability details"
            className="order-last h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.94]"
          >
            <X className="h-4 w-4" />
          </Popover.Close>
        </Tooltip>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5 shrink-0" />
          Private
        </span>
      </div>
      <h3 className="mt-1 text-lg font-semibold leading-snug text-foreground">Busy</h3>
      <p className="mt-0.5 text-[13px] text-muted-foreground tabular-nums">{busyWhenLabel(busy, viewerTimeZone)}</p>
      <div className="mt-3 flex items-center gap-2.5">
        {owner ? <UserAvatar user={owner} size="sm" /> : null}
        <div className="min-w-0">
          <p className="truncate text-[13px] font-medium text-foreground">{busy.ownerDisplayName}</p>
          <p className="text-xs text-muted-foreground">Only free and busy times are shared</p>
        </div>
      </div>
      <div className="mt-3.5 flex flex-wrap gap-1.5">
        {!isGuest && canAccess('calendar') ? (
          <Button variant="secondary" size="sm" className="rounded-full px-3.5" onClick={meetAfter}>
            <Plus className="h-4 w-4" />
            Meet after this
            <span className="sr-only">{` with ${firstName}`}</span>
          </Button>
        ) : null}
        {canAccess('chat') ? (
          <Button variant="ghost" size="sm" className="rounded-full px-3.5" onClick={message}>
            <MessageCircle className="h-4 w-4" />
            Message
          </Button>
        ) : null}
      </div>
    </>
  );
};
