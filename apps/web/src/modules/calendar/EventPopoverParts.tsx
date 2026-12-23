import React, { useState } from 'react';
import { ChevronDown, Users } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { toneClass } from '../../lib/calendarTone';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarViewEvent } from './calendarMappers';
import { EventAttendeeList } from './EventAttendeeList';

const ICON_BUTTON =
  'h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.94] disabled:opacity-50 disabled:pointer-events-none';

/** An icon-only action in the popover head or footer; its name is in the tooltip. */
export const PopoverIconButton: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; danger?: boolean }
> = ({ label, danger = false, className = '', children, ...rest }) => (
  <Tooltip content={label}>
    <button
      type="button"
      className={`${ICON_BUTTON} ${danger ? `${toneClass('red')} hover:bg-[var(--ce-bg)] hover:text-[var(--ce-text)]` : 'hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground'} ${className}`}
      {...rest}
    >
      {children}
      {/* Its name as text, not aria-label, so it can be found by what it says. */}
      <span className="sr-only">{label}</span>
    </button>
  </Tooltip>
);

/** One fact of the event: a muted icon, then the text. */
export const PopoverRow: React.FC<{ icon: React.ReactNode; children: React.ReactNode }> = ({ icon, children }) => (
  <div className="flex items-start gap-3 py-1.5 text-[13px] leading-5 text-foreground">
    <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">
      {icon}
    </span>
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

/**
 * The guests on one line ("4 people · 2 going"); a press opens the list with each answer. The list
 * opens on its own when the organizer has a proposed time to look at.
 */
export const EventPeopleRow: React.FC<{ event: CalendarViewEvent; isOrganizer: boolean; withAnswers: boolean }> = ({
  event: ev,
  isOrganizer,
  withAnswers,
}) => {
  const { getUserById } = useAchilles();
  const hasProposal = isOrganizer && ev.attendees.some((a) => a.proposedStartAt && a.proposedEndAt);
  const [open, setOpen] = useState(hasProposal);
  const listId = React.useId();
  if (ev.attendees.length === 0) return null;
  const going = ev.attendees.filter((a) => a.rsvp === 'accepted').length;
  const shown = ev.attendees.slice(0, 5);
  const count = `${ev.attendees.length} ${ev.attendees.length === 1 ? 'person' : 'people'}`;

  return (
    <PopoverRow icon={<Users />}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
        className="group flex w-full items-center gap-2.5 rounded-md text-left cursor-pointer"
      >
        <span className="flex items-center">
          {shown.map((att) => (
            <UserAvatar key={att.userId} user={getUserById(att.userId)} size="xs" className="-mr-1 rounded-full ring-2 ring-popover" />
          ))}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums transition-colors duration-150 group-hover:text-foreground">
          {withAnswers ? `${count} · ${going} going` : count}
        </span>
        <ChevronDown
          className={`ml-auto h-3.5 w-3.5 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] ${open ? 'rotate-180' : ''}`}
        />
      </button>
      <div
        id={listId}
        inert={!open}
        className={`grid transition-[grid-template-rows] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="min-h-0 overflow-hidden">
          {withAnswers ? (
            <EventAttendeeList event={ev} isOrganizer={isOrganizer} />
          ) : (
            <ul className="pt-1.5 space-y-0.5" aria-label="Guests">
              {ev.attendees.map((att) => {
                const u = getUserById(att.userId);
                return (
                  <li key={att.userId} className="flex items-center gap-2.5 py-1 text-[13px] leading-5">
                    <UserAvatar user={u} size="xs" />
                    <span className="truncate">{att.displayName || u.name}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </PopoverRow>
  );
};
