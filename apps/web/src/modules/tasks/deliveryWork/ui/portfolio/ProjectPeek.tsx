import React, { useEffect, useRef } from 'react';
import { ArrowUpRight, Circle, CircleCheck, Flag, TriangleAlert, UsersRound } from 'lucide-react';
import { UserAvatar } from '../../../../../components/ui/UserAvatar';
import { cn } from '../../../../../lib/cn';
import { formatDate } from '../../dates';
import type { PortfolioRow } from '../../portfolioData';
import { HealthBadge } from '../shared';
import { ProgressRing, ProjectTile, targetDistance } from './projectBits';

const Prop: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="grid min-h-9 grid-cols-[96px_minmax(0,1fr)] items-center gap-2 text-[13px]">
    <span className="text-fg-3">{label}</span>
    <span className="flex min-w-0 items-center gap-2 text-foreground">{children}</span>
  </div>
);

const Section: React.FC<{ title: string; count?: number; children: React.ReactNode }> = ({ title, count, children }) => (
  <section aria-label={title}>
    <h3 className="mb-1.5 flex h-7 items-center gap-2 text-[13px] font-semibold text-foreground">
      {title}
      {count !== undefined && <span className="text-xs font-normal tabular-nums text-fg-3">{count}</span>}
    </h3>
    {children}
  </section>
);

/** A project's standing beside the portfolio: why it is at risk and which milestones are left. Pushes the list on a wide screen, lies over it below 1280 px. */
export const ProjectPeek: React.FC<{
  row: PortfolioRow;
  today: string;
  onOpen: () => void;
  onOpenItem: (id: string) => void;
  onClose: () => void;
}> = ({ row, today, onOpen, onOpenItem, onClose }) => {
  const { project, health, delivery } = row;
  const causes = health.visibleCauses;
  const milestones = [...delivery.milestones].sort((a, b) => a.date.localeCompare(b.date));
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, [project.id]);

  // Esc closes it from anywhere on the page, but not while a dialog, menu or field has the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement as HTMLElement | null;
      if (el?.closest('[role="dialog"],[role="menu"],[role="listbox"]') || el?.matches('input,textarea,select,[contenteditable="true"]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={`${project.name} summary`}
      className={cn(
        'relative flex min-h-0 w-[420px] shrink-0 flex-col border-l border-border bg-background outline-none animate-in fade-in slide-in-from-right-2 duration-200 motion-reduce:animate-none',
        // Under 1280 px it lies over the list instead of squeezing it.
        'max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:z-20 max-xl:w-[380px] max-xl:shadow-xl'
      )}
    >
      {/* The line on its left closes the panel, like the details beside any list. */}
      <button
        type="button"
        onClick={onClose}
        aria-label="Close project summary"
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-pointer transition-colors duration-150 after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 hover:after:bg-ring focus-visible:outline-none focus-visible:after:bg-ring"
      />
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border pl-5 pr-2">
        <ProjectTile project={project} size="xs" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg-2">{project.name}</span>
        <button
          type="button"
          onClick={onOpen}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
          Open project
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5 scroll-fade-y">
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <HealthBadge health={health.health} />
            <span className="ml-auto flex items-center gap-2">
              <ProgressRing done={health.progress.done} total={health.progress.total} color={project.color} size={34} />
              <span className="flex flex-col leading-tight">
                <span className="text-[15px] font-semibold tabular-nums text-foreground">{health.progress.pct}%</span>
                <span className="text-xs tabular-nums text-fg-3">
                  {health.progress.done}/{health.progress.total} deliverables
                </span>
              </span>
            </span>
          </div>
          {project.description && <p className="text-sm leading-relaxed text-foreground">{project.description}</p>}
        </div>
        <div>
          <Prop label="Lead">
            {row.lead ? (
              <>
                <UserAvatar user={row.lead} size="xs" />
                <span className="truncate">{row.lead.name}</span>
              </>
            ) : (
              <span className="text-fg-3">No lead</span>
            )}
          </Prop>
          <Prop label="Target">
            <Flag className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
            <span className="tabular-nums">{formatDate(delivery.targetDate)}</span>
            <span className="text-xs text-fg-3">· {targetDistance(delivery.targetDate, today)}</span>
          </Prop>
          <Prop label="Teams">
            <UsersRound className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
            <span className="truncate" title={row.teams.join(', ')}>
              {row.teams.length ? row.teams.join(', ') : 'No team'}
            </span>
          </Prop>
          <Prop label="Members">
            <span className="flex gap-0.5">
              {row.members.slice(0, 8).map((m) => (
                <UserAvatar key={m.id} user={m} size="xs" />
              ))}
            </span>
            {row.members.length > 8 && <span className="text-xs tabular-nums text-fg-3">+{row.members.length - 8}</span>}
          </Prop>
        </div>
        {causes.length > 0 && (
          <Section title="Why it is at risk" count={causes.length}>
            <ul className="space-y-0.5">
              {causes.map((cause, i) => {
                const body = (
                  <>
                    <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ce-text)] cal-tone-orange" aria-hidden="true" />
                    <span className="min-w-0">{cause.label}</span>
                  </>
                );
                return (
                  <li key={`${cause.kind}-${cause.itemId ?? i}`}>
                    {cause.itemId && !cause.restricted ? (
                      <button
                        type="button"
                        onClick={() => onOpenItem(cause.itemId!)}
                        className="flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left text-[13.5px] text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        {body}
                      </button>
                    ) : (
                      <span className="flex items-start gap-2 px-1.5 py-1 text-[13.5px] text-foreground">{body}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </Section>
        )}
        <Section title="Milestones" count={milestones.length || undefined}>
          {milestones.length === 0 ? (
            <p className="py-1 text-[13px] text-fg-3">No milestones yet.</p>
          ) : (
            <ul>
              {milestones.map((m) => (
                <li key={m.id} className="flex min-h-8 items-center gap-2 text-[13.5px]">
                  {m.done ? (
                    <CircleCheck className="h-4 w-4 shrink-0 text-[var(--ce-text)] cal-tone-green" aria-label="Done" />
                  ) : (
                    <Circle className={cn('h-4 w-4 shrink-0', m.date < today ? 'text-[var(--ce-text)] cal-tone-red' : 'text-fg-3')} aria-label="Open" />
                  )}
                  <span className={cn('min-w-0 flex-1 truncate', m.done ? 'text-fg-3' : 'text-foreground')}>{m.title}</span>
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{formatDate(m.date)}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </aside>
  );
};
