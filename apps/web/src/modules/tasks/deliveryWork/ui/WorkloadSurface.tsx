import React, { useMemo, useState } from 'react';
import { CircleDashed } from 'lucide-react';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { useIsPhone } from '../../../../lib/phone';
import { cn } from '../../../../lib/cn';
import { TODAY_BADGE } from '../../../../lib/calendarTone';
import { useAchilles } from '../../../../store/AchillesContext';
import type { DeliverySurfaceProps } from '../../workSurface';
import { addCalendarDays, formatDate, WORKLOAD_HORIZON_DAYS } from '../dates';
import { defaultDelivery } from '../defaults';
import { usePortfolioData } from '../portfolioData';
import type { ProjectDeliveryState, WorkItem } from '../types';
import { computeWorkload, type WorkloadGroup } from '../workload';

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekday = (iso: string) => WEEKDAY[new Date(`${iso}T12:00:00Z`).getUTCDay()];

const linkClass =
  'inline-flex h-7 items-center rounded-md px-1.5 text-[13px] font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

/** The work behind a row, opened under it. */
const ItemList: React.FC<{ items: WorkItem[]; today: string; openItem: (id: string) => void; who?: (item: WorkItem) => string }> = ({
  items,
  today,
  openItem,
  who,
}) => (
  <ul className="pb-2 pl-9 max-md:pl-0">
    {items.map((item) => (
      <li key={item.id}>
        <button
          type="button"
          onClick={() => openItem(item.id)}
          className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span className="shrink-0 text-xs tabular-nums text-fg-3">{item.key ?? item.id}</span>
          <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
          <span
            className={cn(
              'shrink-0 text-xs tabular-nums',
              item.dueDate && item.dueDate < today ? 'text-[var(--ce-text)] cal-tone-red' : 'text-fg-3'
            )}
          >
            {who ? who(item) : item.dueDate ? `Due ${formatDate(item.dueDate)}` : 'No due date'}
          </span>
        </button>
      </li>
    ))}
  </ul>
);

const rowGrid = 'grid grid-cols-[minmax(150px,1.3fr)_repeat(7,minmax(0,1fr))_96px] items-center gap-1';

/** Open work due in the next seven days, one row per person and one column per day; late work sits on today in red. */
export const WorkloadSurface: React.FC<DeliverySurfaceProps> = (props) => {
  const { users, currentUser } = useAchilles();
  const isPhone = useIsPhone();
  const { rows, today } = usePortfolioData(props);
  const [expanded, setExpanded] = useState<string | null>(null);
  const userById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const deliveryOf = (projectId: string): ProjectDeliveryState => {
    const row = rows.find((r) => r.project.id === projectId);
    if (row) return row.delivery;
    const synthetic = { id: projectId, key: '', name: '', color: '#64748b', description: '', leadId: currentUser.id, memberIds: [], visibility: 'company' as const };
    return defaultDelivery(synthetic, props.items, today);
  };
  const archived = new Set(rows.filter((r) => r.archived).map((r) => r.project.id));
  const workload = computeWorkload(props.items, users, archived, deliveryOf, today);
  const days = Array.from({ length: WORKLOAD_HORIZON_DAYS + 1 }, (_, i) => addCalendarDays(today, i));
  const people: WorkloadGroup[] = [...workload.groups, ...(workload.unassigned.items.length ? [workload.unassigned] : [])];
  const undated = [...workload.undated, ...workload.unassignedUndated];
  const toggle = (key: string) => setExpanded((current) => (current === key ? null : key));
  const openItem = (id: string) => props.open({ kind: 'item', id });

  const cellCount = (group: WorkloadGroup, day: string) =>
    group.items.filter((item) => (day === today ? item.dueDate <= today : item.dueDate === day)).length;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <div className={cn('shrink-0 pt-4', isPhone ? 'px-4' : 'px-6')}>
        <div className="flex items-baseline gap-2">
          <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">Workload</h1>
          <span className="text-[13px] tabular-nums text-fg-3">{people.length}</span>
        </div>
        <p className={cn('flex h-10 items-center text-[13px] text-fg-3', !isPhone && 'mt-2 shadow-[inset_0_-1px_0_var(--border)]')}>
          Open work due through {formatDate(workload.horizonEnd)} · counts, not hours
        </p>
      </div>
      <div className={cn('min-h-0 flex-1 overflow-y-auto', isPhone ? 'px-4 pb-24' : 'px-6 pb-6')}>
        {people.length === 0 ? (
          <p className="py-12 text-center text-[13px] text-muted-foreground">No dated work is due in this window.</p>
        ) : isPhone ? (
          <ul aria-label="Workload" className="-mx-4 py-2">
            {people.map((group) => {
              const key = group.userId ?? 'unassigned';
              const user = group.userId ? userById.get(group.userId) : undefined;
              return (
                <li key={key}>
                  <button
                    type="button"
                    onClick={() => toggle(key)}
                    aria-expanded={expanded === key}
                    className="flex min-h-14 w-full items-center gap-3 px-4 text-left active:bg-accent cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {user ? <UserAvatar user={user} size="sm" /> : <CircleDashed className="h-6 w-6 text-fg-3" aria-hidden="true" />}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[15px] text-foreground">{group.name}</span>
                      <span className="text-[13px] text-fg-3">{group.items.length} due this week</span>
                    </span>
                    {group.overdue.length > 0 && <span className="text-[13px] font-medium text-[var(--ce-text)] cal-tone-red">{group.overdue.length} late</span>}
                  </button>
                  {expanded === key && <div className="px-4"><ItemList items={group.items} today={today} openItem={openItem} /></div>}
                </li>
              );
            })}
          </ul>
        ) : (
          <div role="table" aria-label="Workload" className="py-2">
            <div role="row" className={cn(rowGrid, 'h-9 text-[13px] text-fg-3 shadow-[inset_0_-1px_0_var(--border)]')}>
              <span role="columnheader" className="px-1">Person</span>
              {days.map((day) => (
                <span key={day} role="columnheader" className="flex items-center justify-center gap-1 tabular-nums">
                  {weekday(day)}
                  {day === today ? (
                    <span className={cn(TODAY_BADGE, 'grid h-5 min-w-5 place-items-center px-1 text-xs font-semibold')}>{Number(day.slice(8))}</span>
                  ) : (
                    <span className="font-semibold text-foreground">{Number(day.slice(8))}</span>
                  )}
                </span>
              ))}
              <span role="columnheader" className="pr-1 text-right">Open</span>
            </div>
            {people.map((group) => {
              const key = group.userId ?? 'unassigned';
              const user = group.userId ? userById.get(group.userId) : undefined;
              return (
                <div key={key} role="rowgroup">
                  <div role="row" className={cn(rowGrid, 'min-h-11 rounded-lg py-1 transition-colors duration-150', expanded === key ? 'bg-hover' : 'hover:bg-hover')}>
                    <span role="rowheader" className="min-w-0">
                      <button
                        type="button"
                        onClick={() => toggle(key)}
                        aria-expanded={expanded === key}
                        className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-[13.5px] text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        {user ? <UserAvatar user={user} size="xs" /> : <CircleDashed className="h-5 w-5 shrink-0 text-fg-3" aria-hidden="true" />}
                        <span className="truncate">{group.name}</span>
                      </button>
                    </span>
                    {days.map((day) => {
                      const n = cellCount(group, day);
                      const late = day === today && group.overdue.length > 0;
                      return (
                        <span
                          key={day}
                          role="cell"
                          aria-label={`${n} due ${day === today ? 'today or late' : formatDate(day)}`}
                          className={cn(
                            'grid h-9 place-items-center rounded-md text-[13px] font-semibold tabular-nums',
                            n === 0 ? 'bg-muted/60 text-transparent' : late ? 'bg-[var(--ce-bg)] text-[var(--ce-text)] cal-tone-red' : 'bg-[var(--ce-bg)] text-[var(--ce-text)] cal-tone-blue'
                          )}
                        >
                          {n || ''}
                        </span>
                      );
                    })}
                    <span role="cell" className="flex items-center justify-end gap-2 pr-1 text-[13px] tabular-nums">
                      <span className="text-fg-2">{group.items.length}</span>
                      {group.overdue.length > 0 && <span className="font-medium text-[var(--ce-text)] cal-tone-red">{group.overdue.length} late</span>}
                    </span>
                  </div>
                  {/* The opened work is one row with one cell, so the table stays a table for screen readers. */}
                  {expanded === key && (
                    <div role="row">
                      <div role="cell">
                        <ItemList items={group.items} today={today} openItem={openItem} />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className="mt-2 border-t border-border pt-2">
          <div className="flex min-h-11 items-center gap-2 text-[13px]">
            <CircleDashed className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
            <span className="font-medium text-foreground">No date or PIC</span>
            <span className="min-w-0 truncate text-fg-3">
              {undated.length} open {undated.length === 1 ? 'item' : 'items'} without a due date
              {workload.unassignedUndated.length > 0 ? ` · ${workload.unassignedUndated.length} also without a PIC` : ''}
            </span>
            {undated.length > 0 && (
              <button type="button" onClick={() => toggle('undated')} aria-expanded={expanded === 'undated'} className={cn(linkClass, 'ml-auto')}>
                {expanded === 'undated' ? 'Hide' : 'Show'}
              </button>
            )}
          </div>
          {expanded === 'undated' && (
            <ItemList items={undated} today={today} openItem={openItem} who={(item) => (item.assigneeId ? userById.get(item.assigneeId)?.name : undefined) ?? 'No PIC'} />
          )}
        </div>
      </div>
    </div>
  );
};
