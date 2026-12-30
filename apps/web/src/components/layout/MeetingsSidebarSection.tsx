import React, { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { buttonVariants } from '../ui/button';
import { SearchInput } from '../ui/SearchInput';
import { Tooltip } from '../ui/tooltip';
import { useAccess } from '../../api/AccessProvider';
import { useMeetingsList } from '../../api/queries/useMeetings';
import { COLOR_BAR, toneClass } from '../../lib/calendarTone';
import { formatShortDate, getTimezoneIana } from '../../lib/schedule';
import { instantToWallClock } from '../../lib/zonedTime';
import { eventColorOf, formatInstantRange } from '../../modules/calendar/calendarMappers';
import { describeMeeting } from '../../modules/meetings/state/meetingPresentation';
import { isListedMeeting } from '../../modules/meetings/state/listedMeetings';
import { useMeetingGroups, type ScheduledMeeting } from '../../modules/meetings/state/meetingSchedule';
import { setActiveMeetingId, setCreateDialogOpen, useMeetingsNav } from '../../modules/meetings/state/meetingsNav';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';

/** The line under a meeting's title: Live, its time, its day when past, or its status when it has no time. */
function subline(item: ScheduledMeeting, past: boolean, timeZone: string): React.ReactNode {
  const { meeting, event } = item;
  const range = event ? formatInstantRange(event.startAt, event.endAt, timeZone) : null;
  if (meeting.status === 'live') {
    return (
      <>
        <span className={`inline-flex items-center gap-1.5 font-medium text-[var(--ce-text)] ${toneClass('red')}`}>
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse" />
          Live
        </span>
        {range && <> · {range}</>}
      </>
    );
  }
  if (past && event) return `${formatShortDate(instantToWallClock(event.startAt, timeZone).slice(0, 10))} · ${range}`;
  // With no time to show, the status says the most: Not started, Ended · Event cancelled, Expired.
  return range ?? describeMeeting(meeting).label;
}

export const MeetingsSidebarSection: React.FC = () => {
  const { currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const { activeMeetingId } = useMeetingsNav();
  const enabled = canAccess('meetings');
  const { data: allMeetings = [] } = useMeetingsList({ enabled });
  // Calls are kept out of the list (docs/calendar-meetings.md); an opened call still renders.
  const meetings = useMemo(() => allMeetings.filter(isListedMeeting), [allMeetings]);
  const groups = useMeetingGroups(meetings, enabled);
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const [query, setQuery] = useState('');
  const isGuest = currentUser.orgRole === 'guest';

  const resolvedActiveId = meetings.find((m) => m.id === activeMeetingId)?.id ?? meetings[0]?.id ?? null;
  const needle = query.trim().toLowerCase();
  const shown = groups
    .map((g) => ({ ...g, items: g.items.filter((i) => !needle || i.meeting.title.toLowerCase().includes(needle)) }))
    .filter((g) => g.items.length > 0);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
      <h2 className="sr-only">Meetings</h2>
      <div className="flex items-center gap-1 px-2 pt-2">
        <SearchInput
          size="sm"
          className="flex-1"
          inputClassName="border-transparent bg-muted text-[13px]"
          value={query}
          onChange={setQuery}
          placeholder="Search meetings"
        />
        {!isGuest && (
          <Tooltip content="New Meeting">
            <button
              type="button"
              onClick={() => setCreateDialogOpen(true)}
              aria-label="New Meeting"
              className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
            >
              <Plus className="h-4 w-4" />
            </button>
          </Tooltip>
        )}
      </div>

      <div className="flex-1 px-2 pb-3 overflow-y-auto scroll-fade-y">
        {shown.length === 0 && needle && (
          <p className="px-2 py-6 text-center text-[13px] text-muted-foreground">No meetings match “{query.trim()}”</p>
        )}
        {shown.map((group) => (
          <section key={group.key} aria-label={group.label}>
            <h3 className="px-2 pt-4 pb-1 text-xs font-medium text-muted-foreground first:pt-2">{group.label}</h3>
            {group.items.map((item) => {
              const m = item.meeting;
              const active = resolvedActiveId === m.id;
              const past = group.key === 'past';
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setActiveMeetingId(m.id)}
                  aria-current={active ? 'true' : undefined}
                  className={`w-full flex items-stretch gap-2.5 rounded-lg py-1.5 pl-1.5 pr-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/60'
                  }`}
                >
                  <span
                    aria-hidden
                    className={`w-1 shrink-0 rounded-full ${item.event ? COLOR_BAR[eventColorOf(item.event)] : 'bg-border'} ${past ? 'opacity-40' : ''}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-[13.5px] font-medium leading-5 ${past ? 'text-muted-foreground' : 'text-foreground'}`}>
                      {m.title}
                    </span>
                    <span className="block truncate text-[12.5px] leading-5 text-muted-foreground tabular-nums">
                      {subline(item, past, timeZone)}
                    </span>
                  </span>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
};
