import React, { useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Megaphone,
  Users,
  Video,
} from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useCalendarEvents } from '../../../api/queries/useCalendar';
import { useMeetingsList } from '../../../api/queries/useMeetings';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import {
  addDays,
  addMonths,
  formatMonthYear,
  formatShortDate,
  getMonthGridDates,
  parseIsoDate,
} from '../../../lib/schedule';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { instantToWallClock } from '../../../lib/zonedTime';
import { useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { getTimezoneIana } from '../../../lib/schedule';
import type { WorkHubProps } from './WorkHub';
import {
  linkedMeetingDates,
  linkedMeetingIds,
  sharedCalendarEntries,
  subscriptionForContext,
} from './calendarModel';
import { contextId, contextKind } from './itemRules';
import { useConnectedWork } from './useConnectedWork';
import type { WorkCalendarEntry } from './types';

type DateFilter = 'All' | 'Deadline' | 'Publication' | 'Meeting';

const TYPE_STYLE: Record<WorkCalendarEntry['type'], string> = {
  Deadline: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  Publication: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  Meeting: 'border-teal-500/25 bg-teal-500/10 text-teal-700 dark:text-teal-300',
};

const TYPE_DOT: Record<WorkCalendarEntry['type'], string> = {
  Deadline: 'bg-sky-500',
  Publication: 'bg-rose-500',
  Meeting: 'bg-teal-500',
};

const TYPE_ICON: Record<WorkCalendarEntry['type'], React.ReactNode> = {
  Deadline: <CalendarIcon className="h-3 w-3 shrink-0" />,
  Publication: <Megaphone className="h-3 w-3 shrink-0" />,
  Meeting: <Video className="h-3 w-3 shrink-0" />,
};

function contextLabel(props: WorkHubProps): string {
  const kind = contextKind(props.context);
  const id = contextId(props.context);
  if (kind === 'project') {
    return (
      props.projects.find((project) => project.id === id)?.name ??
      props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ??
      'Project'
    );
  }
  return props.teams.contexts.find((ctx) => ctx.key === props.context)?.name ?? 'Product';
}

function monthRange(anchorIso: string): { first: string; last: string } {
  const date = parseIsoDate(anchorIso);
  const year = date.getFullYear();
  const month = date.getMonth();
  const lastDay = new Date(year, month + 1, 0, 12, 0, 0, 0).getDate();
  const first = `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { first, last: `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}` };
}

export const CalendarHub: React.FC<WorkHubProps> = (props) => {
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const activeTimeZone = useCalendarUiStore((store) => store.primaryTimezone);
  const ianaTimeZone = getTimezoneIana(activeTimeZone);
  const [anchor, setAnchor] = useState(WORKSPACE_TODAY_ISO);
  const [view, setView] = useState<'month' | 'agenda'>('month');
  const [dateFilter, setDateFilter] = useState<DateFilter>('All');
  const [drillDay, setDrillDay] = useState<string | null>(null);

  const name = contextLabel(props);
  const subscription = subscriptionForContext(props.context);
  const subscribed = state.calendarSubscriptions.some(
    (row) => row.kind === subscription.kind && row.id === subscription.id
  );

  const inContextItems = useMemo(() => {
    const seen = new Set<string>();
    const rows = [];
    for (const item of props.items) {
      if (seen.has(item.id) || !props.inContext(item, props.context)) continue;
      seen.add(item.id);
      rows.push(item);
    }
    return rows;
  }, [props.items, props.inContext, props.context]);

  const linkedIds = useMemo(() => {
    const ids = linkedMeetingIds(inContextItems, state.itemLinks);
    if (contextKind(props.context) === 'project') {
      const id = contextId(props.context);
      for (const meeting of app.meetings) {
        if (meeting.projectId === id) ids.add(meeting.id);
      }
    }
    return ids;
  }, [inContextItems, state.itemLinks, props.context, app.meetings]);

  const meetingsEnabled = access.canAccess('meetings') && linkedIds.size > 0;
  const meetingsQuery = useMeetingsList({ enabled: meetingsEnabled });

  const cells = useMemo(() => {
    const parsed = parseIsoDate(anchor);
    return getMonthGridDates(parsed.getFullYear(), parsed.getMonth(), 1);
  }, [anchor]);
  const { first, last } = monthRange(anchor);
  const eventsEnabled = access.canAccess('calendar') && linkedIds.size > 0;
  const window = useMemo(
    () => ({
      fromAt: new Date(`${addDays(first, -1)}T00:00:00.000Z`).toISOString(),
      toAt: new Date(`${addDays(last, 2)}T00:00:00.000Z`).toISOString(),
    }),
    [first, last]
  );
  const eventsQuery = useCalendarEvents(window, { enabled: eventsEnabled });

  const visibleMeetings = useMemo(
    () => (meetingsQuery.data ?? []).filter((meeting) => linkedIds.has(meeting.id) && meeting.kind !== 'call'),
    [meetingsQuery.data, linkedIds]
  );

  const datedMeetings = useMemo(
    () =>
      linkedMeetingDates({
        linkedMeetingIds: linkedIds,
        meetings: visibleMeetings.map((meeting) => ({
          id: meeting.id,
          title: meeting.title,
          startAt: '',
          calendarEventId: meeting.calendarEventId,
        })),
        events: eventsQuery.data ?? [],
        dateOfInstant: (startAt) => instantToWallClock(startAt, ianaTimeZone).slice(0, 10),
      }).map((row) => ({
        ...row,
        title: visibleMeetings.find((meeting) => meeting.id === row.id)?.title ?? row.title,
      })),
    [linkedIds, visibleMeetings, eventsQuery.data, ianaTimeZone]
  );

  const datedMeetingIds = useMemo(
    () => new Set(datedMeetings.map((meeting) => meeting.id)),
    [datedMeetings]
  );
  const undatedMeetings = visibleMeetings.filter((meeting) => !datedMeetingIds.has(meeting.id));

  const entries = useMemo(
    () =>
      sharedCalendarEntries({
        items: props.items,
        projects: props.projects,
        context: props.context,
        inContext: props.inContext,
        meetings: datedMeetings.map((meeting) => ({
          id: meeting.id,
          title: meeting.title,
          dateOn: meeting.dateOn,
          subtitle: 'Meetings · Linked meeting',
        })),
      }),
    [props.items, props.projects, props.context, props.inContext, datedMeetings]
  );

  const monthEntries = useMemo(
    () =>
      entries.filter((entry) => entry.dateOn >= first && entry.dateOn <= last).filter(
        (entry) => dateFilter === 'All' || entry.type === dateFilter
      ),
    [entries, first, last, dateFilter]
  );

  const counts = useMemo(() => {
    const monthAll = entries.filter((entry) => entry.dateOn >= first && entry.dateOn <= last);
    return {
      All: monthAll.length,
      Deadline: monthAll.filter((entry) => entry.type === 'Deadline').length,
      Publication: monthAll.filter((entry) => entry.type === 'Publication').length,
      Meeting: monthAll.filter((entry) => entry.type === 'Meeting').length,
    };
  }, [entries, first, last]);

  const openEntry = (entry: WorkCalendarEntry) => {
    if (entry.itemId) {
      setDrillDay(null);
      props.open({ kind: 'item', id: entry.itemId });
      return;
    }
    if (entry.meetingId) {
      setDrillDay(null);
      app.navigateToEntity('meetings', entry.meetingId);
    }
  };

  const toggleFollow = () => {
    actions.setCalendarSubscription(subscription.kind, subscription.id, !subscribed);
  };

  const renderEntryButton = (entry: WorkCalendarEntry, compact = false) => (
    <button
      key={entry.key}
      type="button"
      onClick={() => openEntry(entry)}
      title={`${entry.type} · ${entry.title}`}
      aria-label={`${entry.type}: ${entry.title}`}
      className={`${
        compact
          ? 'flex w-full items-center gap-1 truncate rounded-[5px] border px-1.5 py-0.5 text-left text-[11px] font-medium transition-[transform,background-color] duration-150 active:scale-[0.98] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40'
          : 'flex min-h-11 w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-sm font-medium hover:brightness-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer'
      } ${TYPE_STYLE[entry.type]}`}
    >
      {TYPE_ICON[entry.type]}
      <span className="min-w-0 flex-1 truncate">{entry.title}</span>
    </button>
  );

  const drillEntries = drillDay ? entries.filter((entry) => entry.dateOn === drillDay) : [];

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-6xl px-4 pb-24 pt-5 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-[-0.01em] text-foreground">
              <CalendarIcon className="h-4.5 w-4.5 text-primary" />
              Calendar
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {name} · Due dates, publication dates and linked meetings
            </p>
          </div>
          <Button
            variant={subscribed ? 'outline' : 'default'}
            size="md"
            onClick={toggleFollow}
            title={`${subscribed ? 'Remove' : 'Add'} ${name} Work dates ${subscribed ? 'from' : 'to'} My calendar`}
            className="max-sm:h-11"
          >
            {subscribed ? <Check className="h-4 w-4" /> : <CalendarPlus className="h-4 w-4" />}
            {subscribed ? 'In My calendar' : 'Show in My calendar'}
          </Button>
        </div>

        <div className="mt-4 flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="iconSm"
                aria-label="Previous month"
                onClick={() => setAnchor(addMonths(anchor, -1))}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAnchor(WORKSPACE_TODAY_ISO)}
              >
                Today
              </Button>
              <Button
                variant="outline"
                size="iconSm"
                aria-label="Next month"
                onClick={() => setAnchor(addMonths(anchor, 1))}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
              <h3 className="ml-2 text-base font-semibold tracking-[-0.01em] text-foreground tabular-nums">
                {formatMonthYear(anchor)}
              </h3>
            </div>
            <div
              role="group"
              aria-label="Calendar view"
              className="inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5"
            >
              {(['month', 'agenda'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                  className={`h-8 rounded-[5px] px-2.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    view === mode
                      ? 'bg-background text-foreground shadow-2xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {mode === 'month' ? 'Month' : 'Agenda'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['All', 'Deadline', 'Publication', 'Meeting'] as const).map((filter) => {
              const active = dateFilter === filter;
              return (
                <button
                  key={filter}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setDateFilter(filter)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    active
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {filter !== 'All' && (
                    <span className={`h-1.5 w-1.5 rounded-full ${TYPE_DOT[filter]}`} />
                  )}
                  {filter}
                  <span className="tabular-nums opacity-70">{counts[filter]}</span>
                </button>
              );
            })}
          </div>
        </div>

        {view === 'month' ? (
          <div className="mt-4 overflow-x-auto">
            <div className="min-w-[640px] overflow-hidden rounded-lg border border-border bg-card">
              <div className="grid grid-cols-7 border-b border-border bg-muted/30">
                {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label) => (
                  <div
                    key={label}
                    className="border-r border-border px-2 py-2 text-xs font-medium uppercase tracking-wider text-muted-foreground last:border-r-0"
                  >
                    {label}
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-7">
                {cells.map((cell) => {
                  const dayEntries = monthEntries.filter((entry) => entry.dateOn === cell.iso);
                  const shown = dayEntries.slice(0, 2);
                  return (
                    <div
                      key={cell.iso}
                      className={`min-h-28 border-b border-r border-border p-1.5 [&:nth-child(7n)]:border-r-0 ${
                        cell.inCurrentMonth ? 'bg-background' : 'bg-muted/25'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setDrillDay(cell.iso)}
                        aria-label={`${formatShortDate(cell.iso)} · ${dayEntries.length} entries`}
                        className={`inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-xs font-semibold tabular-nums transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          cell.iso === WORKSPACE_TODAY_ISO
                            ? 'bg-primary text-primary-foreground'
                            : cell.inCurrentMonth
                              ? 'text-foreground hover:bg-accent'
                              : 'text-muted-foreground/60 hover:bg-accent'
                        }`}
                      >
                        {cell.dayNumber}
                      </button>
                      <div className="mt-1 space-y-1">
                        {shown.map((entry) => renderEntryButton(entry, true))}
                        {dayEntries.length > 2 && (
                          <button
                            type="button"
                            onClick={() => setDrillDay(cell.iso)}
                            className="w-full rounded px-1 py-0.5 text-left text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          >
                            +{dayEntries.length - 2} more
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
            {monthEntries.length === 0 ? (
              <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                No matching dates this month.
              </p>
            ) : (
              (() => {
                const days = [...new Set(monthEntries.map((entry) => entry.dateOn))];
                return days.map((day) => {
                  const dayEntries = monthEntries.filter((entry) => entry.dateOn === day);
                  return (
                    <section key={day} className="border-b border-border last:border-b-0">
                      <button
                        type="button"
                        onClick={() => setDrillDay(day)}
                        className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span>{formatShortDate(day)}</span>
                        <span className="tabular-nums">{dayEntries.length}</span>
                      </button>
                      <div className="space-y-1.5 px-3 pb-3">
                        {dayEntries.map((entry) => renderEntryButton(entry))}
                      </div>
                    </section>
                  );
                });
              })()
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
          <Users className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 text-muted-foreground">
            {subscribed
              ? `${name} Work dates appear as free markers in My calendar. No events are copied.`
              : 'Shared schedule. Personal blocks stay private and are never shown here.'}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-9 shrink-0 max-sm:h-11"
            onClick={() => app.navigateToEntity('calendar')}
          >
            My calendar
          </Button>
        </div>

        {undatedMeetings.length > 0 && (
          <section className="mt-5" aria-label="Linked meetings">
            <h3 className="text-[13px] font-semibold text-foreground">Linked meetings</h3>
            <ul className="mt-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
              {undatedMeetings.map((meeting) => (
                <li key={meeting.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <Video className="h-4 w-4 shrink-0 text-teal-600 dark:text-teal-300" />
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{meeting.title}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-9 max-sm:h-11"
                    onClick={() => app.navigateToEntity('meetings', meeting.id)}
                  >
                    Open meeting
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <Dialog
        open={Boolean(drillDay)}
        onOpenChange={(open) => {
          if (!open) setDrillDay(null);
        }}
      >
        <DialogContent
          title={drillDay ? `${formatShortDate(drillDay)} · ${name}` : name}
          description={`${drillEntries.length} ${drillEntries.length === 1 ? 'entry' : 'entries'}`}
        >
          <div className="space-y-2 p-4">
            {drillEntries.length === 0 ? (
              <p className="text-sm text-muted-foreground">No entries on this date.</p>
            ) : (
              drillEntries.map((entry) => (
                <div key={entry.key}>
                  {renderEntryButton(entry)}
                  <p className="mt-0.5 pl-2 text-[11px] text-muted-foreground">{entry.subtitle}</p>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
