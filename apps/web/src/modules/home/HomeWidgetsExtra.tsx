import type { HomeProjectProgress } from './useHomeWork';
import React from 'react';
import { Bot, CalendarDays, CalendarRange, CircleCheckBig, FolderKanban } from 'lucide-react';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { COLOR_BAR, TODAY_BADGE } from '../../lib/calendarTone';
import type { AgentAuditEntry, AgentDefinition, ApprovalRequest, UserProfile } from '../../types/achilles';
import { ApprovalQuickActions } from '../approvals/ApprovalQuickActions';
import { HomeCard, HomeEmpty, HomeLink, ROW_BASE } from './homeUi';
import { HomeRequestRows } from './HomeRequestRows';
import type { ScheduleEvent } from './useHomeSchedule';
import type { HomeRequestsView } from './useHomeRequests';
import { CancelledEventBadge } from '../calendar/CancelledEventBadge';

const sub = 'truncate text-[12.5px] text-fg-3';

export const HomeApprovals: React.FC<{
  approvals: ApprovalRequest[];
  apiRequests?: HomeRequestsView;
  getUser: (id: string) => UserProfile;
  onOpen: (id: string) => void;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
  onAll: () => void;
}> = ({ approvals, apiRequests, getUser, onOpen, onDecide, onAll }) => (
  <HomeCard title="Approvals" icon={CircleCheckBig} action={<HomeLink onClick={onAll}>All</HomeLink>}>
    {apiRequests?.mode === 'api' ? (
      <HomeRequestRows
        view={apiRequests}
        limit={4}
        empty="You’re all caught up on approvals."
        onOpen={(id) => apiRequests.openRequest(id)}
        onRetry={apiRequests.retryRequests}
        onLoadMore={apiRequests.fetchNextPageRequests}
        showLoadMore={false}
      />
    ) : approvals.length === 0 ? (
      <HomeEmpty>You’re all caught up on approvals.</HomeEmpty>
    ) : (
      approvals.slice(0, 4).map((a) => (
        <div key={a.id} className={cn(ROW_BASE, 'min-h-[60px] py-2.5 pr-3')}>
          <UserAvatar user={getUser(a.requesterId)} size="sm" className="[&>div]:h-8 [&>div]:w-8 [&>div]:text-xs" />
          <button
            type="button"
            onClick={() => onOpen(a.id)}
            className="min-w-0 flex-1 text-left outline-none cursor-pointer focus-visible:underline"
          >
            <div className="truncate text-sm font-medium text-foreground">{a.title}</div>
            <div className={sub}>{a.code}</div>
          </button>
          <ApprovalQuickActions title={a.title} onApprove={() => onDecide(a.id, 'approved')} onReject={() => onDecide(a.id, 'rejected')} />
        </div>
      ))
    )}
  </HomeCard>
);

/** The next seven days, grouped by day, one line per event. */
export const HomeAgenda: React.FC<{
  events: ScheduleEvent[];
  todayIso: string;
  onOpen: (id: string) => void;
  onAll: () => void;
}> = ({ events, todayIso, onOpen, onAll }) => {
  const end = new Date(`${todayIso}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  const week = events.filter((e) => e.date < end.toISOString().slice(0, 10));
  const days = week.reduce<{ label: string; events: ScheduleEvent[] }[]>((acc, e) => {
    const label = e.date === todayIso ? 'Today' : e.dateLabel;
    const last = acc[acc.length - 1];
    if (last?.label === label) last.events.push(e);
    else acc.push({ label, events: [e] });
    return acc;
  }, []);
  return (
    <HomeCard title="This week" icon={CalendarRange} action={<HomeLink onClick={onAll}>Calendar</HomeLink>}>
      {days.length === 0 ? (
        <HomeEmpty>Nothing on your calendar this week.</HomeEmpty>
      ) : (
        days.map((d, i) => (
          <div key={d.label}>
            <div className={cn('mb-0.5 text-xs font-semibold text-fg-2', i > 0 && 'mt-2.5')}>{d.label}</div>
            {d.events.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => onOpen(e.id)}
                className={cn(ROW_BASE, 'h-9 w-[calc(100%+16px)] cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring')}
              >
                <span aria-hidden="true" className={cn(COLOR_BAR[e.color], 'h-4 w-[3px] shrink-0 rounded-full', e.cancelledAt && 'bg-muted-foreground')} />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-[13px]',
                    e.cancelledAt ? 'text-fg-3 line-through decoration-muted-foreground' : 'text-foreground'
                  )}
                >
                  {e.title}
                </span>
                {e.cancelledAt && <CancelledEventBadge wordAlways className="shrink-0" />}
                <span className="shrink-0 text-[12px] tabular-nums text-fg-2">{e.range}</span>
              </button>
            ))}
          </div>
        ))
      )}
    </HomeCard>
  );
};

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** This month, weeks starting on Monday, today in the calendar's red, a dot on days with events. */
export const HomeMonth: React.FC<{
  events: ScheduleEvent[];
  todayIso: string;
  onOpen: () => void;
}> = ({ events, todayIso, onOpen }) => {
  const [y, m, d] = todayIso.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const daysIn = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const prevDays = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  const total = Math.ceil((lead + daysIn) / 7) * 7;
  const colorOn = new Map<number, ScheduleEvent['color']>();
  for (const e of events) {
    if (e.cancelledAt) continue;
    const [ey, em, ed] = e.date.split('-').map(Number);
    if (ey === y && em === m && !colorOn.has(ed)) colorOn.set(ed, e.color);
  }
  return (
    <HomeCard title={`${MONTHS[m - 1]} ${y}`} icon={CalendarDays} label="Month" action={<HomeLink onClick={onOpen}>Calendar</HomeLink>}>
      <div className="grid grid-cols-7 gap-0.5 text-center text-xs tabular-nums">
        {WEEKDAYS.map((w, i) => (
          <span key={i} className="grid h-[22px] place-items-center text-[11px] font-medium text-fg-3">
            {w}
          </span>
        ))}
        {Array.from({ length: total }, (_, i) => {
          const day = i - lead + 1;
          const inMonth = day >= 1 && day <= daysIn;
          const shown = inMonth ? day : day < 1 ? prevDays + day : day - daysIn;
          const weekend = i % 7 >= 5;
          const color = inMonth ? colorOn.get(day) : undefined;
          return (
            <span
              key={i}
              aria-label={inMonth && day === d ? `Today, ${day}` : undefined}
              className={cn('relative grid h-7 place-items-center', !inMonth && 'text-fg-3/50', inMonth && weekend && 'text-fg-3', inMonth && !weekend && 'text-foreground')}
            >
              {inMonth && day === d ? <b className={cn(TODAY_BADGE, 'grid h-[22px] min-w-[22px] place-items-center font-semibold')}>{day}</b> : shown}
              {color && day !== d && <i aria-hidden="true" className={cn(COLOR_BAR[color], 'absolute bottom-0.5 h-1 w-1 rounded-full')} />}
            </span>
          );
        })}
      </div>
    </HomeCard>
  );
};

export const HomeProjects: React.FC<{
  items: HomeProjectProgress[];
  onOpen: (projectId: string) => void;
  onAll: () => void;
}> = ({ items, onOpen, onAll }) => (
  <HomeCard title="Projects" icon={FolderKanban} action={<HomeLink onClick={onAll}>Tasks</HomeLink>}>
    {items.length === 0 ? (
      <HomeEmpty>No projects with tasks yet.</HomeEmpty>
    ) : (
      items.map(({ project, progress }) => (
        <button
          key={project.id}
          type="button"
          onClick={() => onOpen(project.id)}
          className={cn(ROW_BASE, 'w-[calc(100%+16px)] flex-wrap gap-y-1.5 py-2 cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring')}
        >
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-[3px]" style={{ backgroundColor: project.color }} />
          <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{project.name}</span>
          {progress && (
            <>
              <span className="shrink-0 text-xs tabular-nums text-fg-2">
                {progress.done}/{progress.total} tasks
              </span>
              <span className="h-1 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} aria-label={`${project.name} progress`}>
                <span className="block h-full rounded-full" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%`, backgroundColor: project.color }} />
              </span>
            </>
          )}
        </button>
      ))
    )}
  </HomeCard>
);

export const HomeAgentActivity: React.FC<{
  entries: AgentAuditEntry[];
  agents: AgentDefinition[];
  onOpen: () => void;
}> = ({ entries, agents, onOpen }) => (
  <HomeCard title="Agent activity" icon={Bot} action={<HomeLink onClick={onOpen}>Agents</HomeLink>}>
    {entries.length === 0 ? (
      <HomeEmpty>No agent runs yet.</HomeEmpty>
    ) : (
      entries.slice(0, 4).map((e) => {
        const agent = agents.find((a) => a.id === e.agentId);
        return (
          <button
            key={e.id}
            type="button"
            onClick={onOpen}
            className={cn(ROW_BASE, 'w-[calc(100%+16px)] items-start py-2 cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring')}
          >
            {agent ? <AgentAvatar icon={agent.icon} tone={agent.accentTone} size="sm" /> : <Bot className="mt-1 h-4 w-4 text-fg-3" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] text-foreground">
                <b className="font-semibold">{e.agentName}</b> · {e.prompt}
              </span>
              <span className={sub}>
                {e.outcome === 'blocked' ? 'Blocked' : e.outcome === 'filtered' ? 'Some sources filtered' : 'Done'} · {e.timestamp.slice(0, 5)}
              </span>
            </span>
          </button>
        );
      })
    )}
  </HomeCard>
);
