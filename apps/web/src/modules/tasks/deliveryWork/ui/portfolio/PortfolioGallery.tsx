import React from 'react';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import { UserAvatar } from '../../../../../components/ui/UserAvatar';
import { cn } from '../../../../../lib/cn';
import { formatDate } from '../../dates';
import type { PortfolioRow } from '../../portfolioData';
import { HealthBadge } from '../shared';
import { ProgressRing, ProjectTile, targetDistance } from './projectBits';

const DAY = 864e5;

/** Start to target as a thin strip: the elapsed part in the project's color, milestones as diamonds, today as a line. */
const DateStrip: React.FC<{ row: PortfolioRow; today: string }> = ({ row, today }) => {
  const from = Date.parse(row.start);
  const span = Math.max(DAY, Date.parse(row.delivery.targetDate) - from);
  const at = (iso: string) => Math.max(0, Math.min(100, ((Date.parse(iso) - from) / span) * 100));
  const now = at(today);
  return (
    <div aria-hidden="true">
      <div className="relative h-1.5 rounded-full bg-hover">
        <span className="absolute inset-y-0 left-0 rounded-full opacity-60" style={{ width: `${now}%`, backgroundColor: row.project.color }} />
        {row.delivery.milestones.map((m) => (
          <span
            key={m.id}
            title={`${m.title} · ${formatDate(m.date)}`}
            className={cn(
              'absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] border-[1.5px] border-fg-2',
              m.done ? 'bg-fg-2' : 'bg-background'
            )}
            style={{ left: `${at(m.date)}%` }}
          />
        ))}
        {today >= row.start && today <= row.delivery.targetDate && (
          <span className="absolute -inset-y-1 w-[1.5px] cal-tone-red bg-[var(--ce-text)]" style={{ left: `${now}%` }} />
        )}
      </div>
      <div className="mt-1.5 flex justify-between text-[11.5px] tabular-nums text-fg-3">
        <span>{formatDate(row.start)}</span>
        <span>{formatDate(row.delivery.targetDate)}</span>
      </div>
    </div>
  );
};

/** One card per project: enough to recognise it and see where it stands without opening it. */
export const PortfolioGallery: React.FC<{
  rows: PortfolioRow[];
  today: string;
  selectedId: string | null;
  onOpen: (id: string) => void;
}> = ({ rows, today, selectedId, onOpen }) => (
  <ul aria-label="Projects" className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3.5 py-4">
    {rows.map((row) => {
      const { project, health } = row;
      const cause = health.visibleCauses[0];
      const pct = health.progress.pct;
      return (
        <li key={project.id} className="min-w-0">
          <button
            type="button"
            onClick={() => onOpen(project.id)}
            aria-label={`${project.name}, ${health.health}`}
            aria-pressed={selectedId === project.id}
            className={cn(
              'flex h-full w-full flex-col gap-3.5 rounded-2xl border bg-background p-4 text-left transition-[border-color,box-shadow,transform] duration-200 ease-out cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40 hover:-translate-y-px hover:shadow-[0_10px_30px_-14px_rgb(15_23_42/0.18)] motion-reduce:hover:translate-y-0',
              selectedId === project.id ? 'border-fg-3' : 'border-border hover:border-fg-3/40'
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <ProjectTile project={project} size="md" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[14.5px] font-semibold text-foreground">{project.name}</span>
                <span className="truncate text-[12.5px] text-fg-3">
                  {project.key}
                  {row.lead ? ` · ${row.lead.name}` : ''}
                </span>
              </span>
              <HealthBadge health={health.health} />
            </span>
            <span className="flex items-center gap-2.5">
              <ProgressRing done={health.progress.done} total={health.progress.total} color={project.color} />
              <span className="flex flex-col leading-tight">
                <span className="text-[15px] font-semibold tabular-nums text-foreground">{health.progress.total ? `${pct}%` : 'Planning'}</span>
                <span className="text-xs text-fg-3">
                  {health.progress.done} of {health.progress.total} deliverables
                </span>
              </span>
              <span className="ml-auto flex flex-col text-right leading-tight">
                <span className="text-[13px] font-semibold tabular-nums text-foreground">{targetDistance(row.delivery.targetDate, today)}</span>
                <span className="text-xs text-fg-3">Target {formatDate(row.delivery.targetDate)}</span>
              </span>
            </span>
            <DateStrip row={row} today={today} />
            <span className={cn('flex min-w-0 items-center gap-1.5 text-[12.5px]', cause ? 'text-[var(--ce-text)] cal-tone-orange' : 'text-fg-3')}>
              {cause ? <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              <span className="truncate">{cause ? cause.label : 'Nothing blocking'}</span>
              {health.visibleCauses.length > 1 && <span className="shrink-0 text-fg-3">+{health.visibleCauses.length - 1}</span>}
            </span>
            <span className="mt-auto flex min-w-0 items-center gap-2">
              <span className="flex shrink-0 gap-0.5">
                {row.members.slice(0, 4).map((m) => (
                  <UserAvatar key={m.id} user={m} size="xs" />
                ))}
              </span>
              <span className="ml-auto truncate text-xs text-fg-3">{row.teams.join(' · ')}</span>
            </span>
          </button>
        </li>
      );
    })}
  </ul>
);
