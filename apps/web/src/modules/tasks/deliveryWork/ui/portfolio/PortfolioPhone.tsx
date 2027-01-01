import React from 'react';
import { TriangleAlert } from 'lucide-react';
import type { DataGroup } from '../../../../../components/ui/data-table';
import { cn } from '../../../../../lib/cn';
import type { PortfolioRow } from '../../portfolioData';
import { HealthBadge } from '../shared';
import { ProgressRing, ProjectTile, shortTarget, targetDistance } from './projectBits';

/** The table on a phone: one line per project in the view's sections, health on the right. */
export const PortfolioPhoneList: React.FC<{
  groups: DataGroup<PortfolioRow>[];
  today: string;
  onOpen: (id: string) => void;
}> = ({ groups, today, onOpen }) => (
  <div className="-mx-4">
    {groups
      .filter((g) => g.rows.length > 0)
      .map((g) => (
        <section key={g.key} aria-label={g.label} className="pb-2">
          <h2 className="flex items-center gap-1.5 px-4 pt-3 pb-1 text-[13px] font-semibold text-muted-foreground">
            {g.label}
            <span className="font-medium tabular-nums text-fg-3">{g.rows.length}</span>
          </h2>
          <ul>
            {g.rows.map((row, i) => (
              <li key={row.project.id} className="relative">
                {i > 0 && <span aria-hidden="true" className="absolute top-0 right-0 left-[60px] h-px bg-border" />}
                <button
                  type="button"
                  onClick={() => onOpen(row.project.id)}
                  className="flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-150 active:bg-accent cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <ProjectTile project={row.project} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[15px] font-medium text-foreground">{row.project.name}</span>
                    <span className="truncate text-[13px] text-fg-3">
                      {row.lead ? `${row.lead.name} · ` : ''}
                      {shortTarget(row.delivery.targetDate, today)}
                    </span>
                  </span>
                  <HealthBadge health={row.health.health} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
  </div>
);

/** The gallery on a phone: smaller cards, at risk first, with the first reason. */
export const PortfolioPhoneCards: React.FC<{
  rows: PortfolioRow[];
  today: string;
  onOpen: (id: string) => void;
}> = ({ rows, today, onOpen }) => (
  <ul aria-label="Projects" className="flex flex-col gap-2.5 py-3">
    {[...rows]
      .sort((a, b) => Number(b.health.health === 'At risk') - Number(a.health.health === 'At risk'))
      .map((row) => {
        const { project, health } = row;
        const cause = health.visibleCauses[0];
        return (
          <li key={project.id}>
            <button
              type="button"
              onClick={() => onOpen(project.id)}
              aria-label={`${project.name}, ${health.health}`}
              className="flex w-full flex-col gap-3 rounded-2xl border border-border bg-background p-3.5 text-left transition-transform duration-150 active:scale-[0.99] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <ProjectTile project={project} size="md" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[15px] font-semibold text-foreground">{project.name}</span>
                  <span className="truncate text-[13px] text-fg-3">
                    {row.lead ? `${row.lead.name} · ` : ''}
                    {shortTarget(row.delivery.targetDate, today)}
                  </span>
                </span>
                <HealthBadge health={health.health} />
              </span>
              <span className="flex items-center gap-2.5">
                <ProgressRing done={health.progress.done} total={health.progress.total} color={project.color} />
                <span className="flex flex-col leading-tight">
                  <span className="text-[15px] font-semibold tabular-nums text-foreground">{health.progress.pct}%</span>
                  <span className="text-xs tabular-nums text-fg-3">
                    {health.progress.done}/{health.progress.total}
                  </span>
                </span>
                <span className="ml-auto text-[13px] text-fg-2">{targetDistance(row.delivery.targetDate, today)}</span>
              </span>
              {cause && (
                <span className={cn('flex min-w-0 items-center gap-1.5 text-[13px] text-[var(--ce-text)] cal-tone-orange')}>
                  <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{cause.label}</span>
                </span>
              )}
            </button>
          </li>
        );
      })}
  </ul>
);
