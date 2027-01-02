import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Inbox, Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { RequestView } from './requestsTypes';
import { DECISION_TONE, decisionText, StatusPill } from './requestVisuals';
import { IntakeDetail } from './IntakeDetail';
import { useRequests } from './useRequests';

/**
 * Team → Intake. Uses the same request queue, permissions and triage decisions as
 * Requests → Team inbox, scoped to this People team: waiting requests first, decided ones under them.
 */
export const TeamIntake: React.FC<{ teamId: string; actions?: React.ReactNode }> = ({ teamId, actions }) => {
  const req = useRequests();
  const team = req.teams.find((t) => t.id === teamId);
  const access = req.teamAccess(teamId);
  const waiting = access.allowed ? req.teamQueue(teamId) : [];
  const resolved = useMemo(
    () =>
      access.allowed
        ? req.views.filter((v) => v.kind === 'triage' && v.teamId === teamId && v.decision !== 'pending' && v.decision !== 'needs_info')
        : [],
    [access.allowed, req.views, teamId]
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const all = [...waiting, ...resolved];
  const active = all.find((r) => r.id === selectedId) ?? waiting[0] ?? null;

  // Below 1024 px the list and the request take turns, so Back and the focus move between them.
  const narrow = useMediaQuery('(width < 64rem)');
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusRow = (id: string) => listRef.current?.querySelector<HTMLElement>(`[data-request-id="${CSS.escape(id)}"]`)?.focus();
  const later = (fn: () => void) => requestAnimationFrame(fn);

  const select = (id: string) => {
    setSelectedId(id);
    if (narrow) later(() => detailRef.current?.querySelector<HTMLElement>('article')?.focus());
  };
  const backToList = () => {
    const id = selectedId;
    setSelectedId(null);
    if (id) later(() => focusRow(id));
  };
  usePhoneBack(narrow && Boolean(selectedId && active), backToList);

  // A request that leaves the queue (moved to another team) hands the focus to the next one, or the heading.
  const shown = useRef<{ id: string | null; index: number }>({ id: null, index: 0 });
  useEffect(() => {
    const prev = shown.current;
    const gone = prev.id !== null && !all.some((r) => r.id === prev.id);
    if (selectedId && !all.some((r) => r.id === selectedId)) setSelectedId(null);
    if (gone) {
      const next = all[Math.min(prev.index, all.length - 1)];
      later(() => (next ? focusRow(next.id) : headingRef.current?.focus()));
    }
    shown.current = { id: active?.id ?? null, index: active ? all.findIndex((r) => r.id === active.id) : 0 };
  }, [all, selectedId, active?.id]);

  if (!team) {
    return (
      <section aria-label="Team intake" className="px-4 py-6 text-[13px] text-fg-3">
        Team intake is unavailable.
      </section>
    );
  }

  const showDetailOnPhone = Boolean(selectedId && active);

  return (
    <section aria-label={`${team.name} team inbox`} className="flex h-full min-h-0 flex-col">
      <div className="flex h-[68px] shrink-0 items-center gap-2 border-b border-border px-6 max-md:px-4">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-muted text-fg-2">
          <Inbox className="h-4 w-4" aria-hidden="true" />
        </span>
        <h1 ref={headingRef} tabIndex={-1} className="text-lg font-semibold tracking-[-0.02em] text-foreground outline-none">Intake</h1>
        <span className="text-[13px] tabular-nums text-fg-3">{waiting.length}</span>
        <span className="flex-1" />
        {actions}
      </div>
      {!access.allowed ? (
        <div className="flex flex-1 items-center justify-center px-6 py-10 text-center">
          <p className="flex max-w-sm items-start gap-2 text-[13px] text-fg-3">
            <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            Only the {team.name} lead or an organization admin can triage this queue.
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div
            ref={listRef}
            role="region"
            aria-label={`${team.name} intake`}
            className={cn('w-full shrink-0 overflow-y-auto border-r border-border p-2 lg:w-[340px]', showDetailOnPhone && 'max-lg:hidden')}
          >
            {all.length === 0 ? (
              <p className="px-3 py-14 text-center text-[13px] text-fg-3">No requests yet. New ones land here.</p>
            ) : (
              <>
                <IntakeSection title="Waiting" items={waiting} activeId={active?.id ?? null} onSelect={select} />
                <IntakeSection title="Resolved" items={resolved} activeId={active?.id ?? null} onSelect={select} defaultOpen={waiting.length === 0} />
              </>
            )}
          </div>
          <div ref={detailRef} className={cn('min-w-0 flex-1 overflow-y-auto', !showDetailOnPhone && 'max-lg:hidden')}>
            {active ? (
              <IntakeDetail request={active} onBack={backToList} />
            ) : (
              <p className="px-6 py-14 text-center text-[13px] text-fg-3">Nothing waiting. Pick a resolved request to see what was decided.</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

/** A folding group of requests: Waiting opens by default, Resolved stays folded while work waits. */
const IntakeSection: React.FC<{
  title: string;
  items: RequestView[];
  activeId: string | null;
  onSelect: (id: string) => void;
  defaultOpen?: boolean;
}> = ({ title, items, activeId, onSelect, defaultOpen = true }) => {
  // Follows the default until the viewer folds or opens it, so Resolved opens once nothing waits.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? defaultOpen;
  const { getUser } = useRequests();
  if (items.length === 0) return null;
  return (
    <section aria-label={title} className="mb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setChosen(!open)}
        className="flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <ChevronDown className={cn('h-3.5 w-3.5 text-fg-3 transition-transform duration-200', !open && '-rotate-90')} aria-hidden="true" />
        {title}
        <span className="text-xs font-normal tabular-nums text-fg-3">{items.length}</span>
      </button>
      {open && (
        <ul className="mt-0.5 space-y-0.5">
          {items.map((r) => {
            const reporter = getUser(r.reporterId);
            const waiting = r.decision === 'pending' || r.decision === 'needs_info';
            return (
              <li key={r.id}>
                <button
                  type="button"
                  data-request-id={r.id}
                  onClick={() => onSelect(r.id)}
                  aria-current={activeId === r.id ? 'true' : undefined}
                  className={cn(
                    'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    activeId === r.id ? 'bg-hover' : 'hover:bg-hover'
                  )}
                >
                  <UserAvatar user={reporter} size="xs" className="mt-0.5" />
                  <span className="min-w-0 flex-1">
                    <span className={cn('block truncate text-sm', waiting ? 'font-semibold text-foreground' : 'text-fg-2')}>{r.title}</span>
                    <span className="mt-0.5 block truncate text-xs text-fg-3">
                      {reporter.name} · {r.submittedAt}
                    </span>
                  </span>
                  {!waiting && <StatusPill label={decisionText(r)} tone={DECISION_TONE[r.decision]} />}
                  {r.decision === 'needs_info' && <StatusPill label="Revision asked" tone={DECISION_TONE.needs_info} />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
