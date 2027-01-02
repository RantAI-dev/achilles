import React from 'react';
import { TriangleAlert } from 'lucide-react';
import { cn } from '../../../../../lib/cn';
import { TODAY_BADGE } from '../../../../../lib/calendarTone';
import { addCalendarDays, formatDate } from '../../dates';
import type { PortfolioRow } from '../../portfolioData';
import { ProjectTile } from './projectBits';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** First of each month inside the window, as [label, iso]. */
function monthStarts(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  let [y, m] = from.split('-').map(Number);
  for (;;) {
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    const iso = `${y}-${String(m).padStart(2, '0')}-01`;
    if (iso > to) return out;
    out.push([MONTHS[m - 1], iso]);
  }
}

/** Projects as bars from first work to target, filled as far as they are done; milestones as diamonds, today as a line. Fits the panel. */
export const PortfolioTimeline: React.FC<{
  rows: PortfolioRow[];
  today: string;
  selectedId: string | null;
  onOpen: (id: string) => void;
}> = ({ rows, today, selectedId, onOpen }) => {
  const starts = rows.map((r) => r.start);
  const ends = rows.map((r) => r.delivery.targetDate);
  const from = addCalendarDays([today, ...starts].sort()[0], -7);
  const to = addCalendarDays([today, ...ends].sort().at(-1)!, 10);
  const span = Date.parse(to) - Date.parse(from);
  const at = (iso: string) => ((Date.parse(iso) - Date.parse(from)) / span) * 100;
  const months = monthStarts(from, to);
  const grid = {
    backgroundImage: months.map(() => 'linear-gradient(var(--border), var(--border))').join(','),
    backgroundSize: months.map(() => '1px 100%').join(','),
    backgroundPosition: months.map(([, iso]) => `${at(iso)}% 0`).join(','),
    backgroundRepeat: 'no-repeat',
  };
  return (
    <div role="table" aria-label="Project roadmap" className="min-w-0 py-1">
      <div role="row" className="sticky top-0 z-10 grid h-9 grid-cols-[minmax(160px,260px)_minmax(0,1fr)] items-center bg-background text-[13px] text-fg-3 shadow-[inset_0_-1px_0_var(--border)]">
        <span role="columnheader" className="px-2">Project</span>
        <span role="columnheader" className="relative h-full">
          <span className="sr-only">Schedule</span>
          <span aria-hidden="true">
            {(months.length === 0 || at(months[0][1]) > 8) && (
              <span className="absolute top-2 left-1.5 tabular-nums">{MONTHS[Number(from.slice(5, 7)) - 1]}</span>
            )}
            {months.filter(([, iso]) => at(iso) < 96).map(([label, iso]) => (
              <span key={iso} className="absolute top-2 pl-1.5 tabular-nums" style={{ left: `${at(iso)}%` }}>
                {label}
              </span>
            ))}
            <span className={cn(TODAY_BADGE, 'absolute bottom-0 z-10 -translate-x-1/2 translate-y-1/2 px-1.5 text-[10.5px] font-semibold leading-4')} style={{ left: `${at(today)}%` }}>
              Today
            </span>
          </span>
        </span>
      </div>
      {rows.map((row) => {
        const { project, health } = row;
        const left = at(row.start);
        const width = Math.max(0.8, at(row.delivery.targetDate) - left);
        const roomy = width > 16;
        // A short bar's label goes on the side with more room and is cut there, so nothing scrolls sideways.
        const labelLeft = left > 100 - left - width;
        const risk = health.health === 'At risk';
        return (
          <div
            key={project.id}
            role="row"
            className={cn(
              'grid h-12 grid-cols-[minmax(160px,260px)_minmax(0,1fr)] rounded-lg transition-colors duration-150',
              selectedId === project.id ? 'bg-brand-soft' : 'hover:bg-hover'
            )}
          >
            <span role="rowheader" className="flex min-w-0 items-center">
              <button
                type="button"
                onClick={() => onOpen(project.id)}
                className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left text-sm text-foreground outline-none cursor-pointer focus-visible:underline"
              >
                <ProjectTile project={project} size="xs" />
                <span className="truncate">{project.name}</span>
                {risk && (
                  <TriangleAlert className="ml-auto h-3.5 w-3.5 shrink-0 text-[var(--ce-text)] cal-tone-orange" aria-label="At risk" />
                )}
              </button>
            </span>
            <span role="cell" className="relative overflow-hidden" style={grid}>
              <span aria-hidden="true" className="absolute inset-y-0 w-[1.5px] bg-[var(--ce-text)] cal-tone-red opacity-50" style={{ left: `${at(today)}%` }} />
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                onClick={() => onOpen(project.id)}
                className="absolute top-2.5 flex h-7 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-md px-2 text-[12.5px] font-medium cursor-pointer transition-[filter] duration-150 hover:brightness-[0.97]"
                style={{
                  left: `${left}%`,
                  width: `${width}%`,
                  color: `color-mix(in oklab, ${project.color} 70%, var(--foreground))`,
                  backgroundColor: `color-mix(in oklab, ${project.color} 14%, var(--background))`,
                  boxShadow: `inset 3px 0 0 ${project.color}`,
                }}
              >
                <span
                  className="absolute inset-y-0 left-0"
                  style={{ width: `${health.progress.pct}%`, backgroundColor: `color-mix(in oklab, ${project.color} 24%, var(--background))` }}
                />
                {roomy && (
                  <>
                    <span className="relative truncate">{project.name}</span>
                    <span className="relative ml-auto shrink-0 tabular-nums opacity-75">
                      {health.progress.done}/{health.progress.total}
                    </span>
                  </>
                )}
              </button>
              {!roomy && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute top-1/2 -translate-y-1/2 truncate whitespace-nowrap text-[12.5px] font-medium text-foreground',
                    labelLeft ? 'pr-2 text-right' : 'pl-2'
                  )}
                  style={labelLeft ? { right: `${100 - left}%`, maxWidth: `${left}%` } : { left: `${left + width}%`, maxWidth: `${100 - left - width}%` }}
                >
                  {project.name} <span className="tabular-nums text-fg-3">{health.progress.done}/{health.progress.total}</span>
                </span>
              )}
              {row.delivery.milestones.map((m) => (
                <span
                  key={m.id}
                  title={`${m.title} · ${formatDate(m.date)}`}
                  className={cn(
                    'absolute top-1/2 z-[1] h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] border-[1.5px] border-fg-2',
                    m.done ? 'bg-fg-2' : 'bg-background'
                  )}
                  style={{ left: `${at(m.date)}%` }}
                />
              ))}
              <span className="sr-only">
                {formatDate(row.start)} to {formatDate(row.delivery.targetDate)}, {health.progress.done} of {health.progress.total} done
              </span>
            </span>
          </div>
        );
      })}
    </div>
  );
};
