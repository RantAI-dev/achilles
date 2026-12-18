import React, { useMemo, useState } from 'react';
import { AlertTriangle, CalendarClock, CircleCheck, Circle } from 'lucide-react';
import type { TaskItem } from '../../../../types/achilles';
import { formatDate, isValidDate, maxIso, minIso } from '../dates';
import { addMilestone, setMilestoneDone } from '../controls';
import { computeReadiness } from '../health';
import { activeDeliverables, isItemDone, itemKeyLabel, publishDateOf } from '../items';
import {
  Badge,
  ButtonRow,
  EmptyState,
  Field,
  FormError,
  GhostButton,
  PrimaryButton,
  ReadOnlyNote,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
  inputClass,
} from './shared';
import type { ProjectTabProps } from './context';

function dayNumber(iso: string): number {
  return Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
}

export const ProjectTimelineTab: React.FC<ProjectTabProps> = (tab) => {
  const { props, project, allItems, delivery, access, current, today, health, commit } = tab;
  const editable = access.canManage && delivery.status === 'active';
  const deliverables = useMemo(
    () =>
      activeDeliverables(allItems, project.id).sort((a, b) => {
        const ad = maxIso(a.dueDate, publishDateOf(a, delivery)) ?? '9999';
        const bd = maxIso(b.dueDate, publishDateOf(b, delivery)) ?? '9999';
        return ad.localeCompare(bd);
      }),
    [allItems, project.id, delivery]
  );

  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ title: '', date: '', required: true });
  const [error, setError] = useState('');
  const [milestoneError, setMilestoneError] = useState('');

  const dated = deliverables.filter((item) =>
    Boolean(item.startDate || item.dueDate || publishDateOf(item, delivery))
  );
  const unscheduled = deliverables.filter(
    (item) => !item.startDate && !item.dueDate && !publishDateOf(item, delivery)
  );

  const allDates = [
    ...deliverables.flatMap((item) => [item.startDate, item.dueDate, publishDateOf(item, delivery)]),
    ...delivery.milestones.map((milestone) => milestone.date),
    delivery.targetDate,
    today,
  ].filter((value): value is string => Boolean(value && isValidDate(value)));
  const minDate = minIso(...allDates) ?? today;
  const maxDate = maxIso(...allDates) ?? today;
  const startDay = dayNumber(minDate);
  const totalDays = Math.max(7, dayNumber(maxDate) - startDay + 1);
  const pct = (iso: string) => Math.max(0, Math.min(100, ((dayNumber(iso) - startDay) / totalDays) * 100));
  const targetPct = pct(delivery.targetDate);

  const submitMilestone = (event: React.FormEvent) => {
    event.preventDefault();
    setMilestoneError('');
    const result = addMilestone(
      delivery,
      { title: draft.title, date: draft.date, required: draft.required },
      current.id
    );
    if (!result.ok) {
      setMilestoneError(result.error);
      return;
    }
    commit(() => result.value);
    setDraft({ title: '', date: '', required: true });
    setAdding(false);
  };

  const toggleMilestone = (id: string, done: boolean) => {
    setError('');
    const result = setMilestoneDone(delivery, id, done, current.id);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    commit(() => result.value);
  };

  return (
    <div className="space-y-2">
      {health.visibleCauses.length > 0 && (
        <SurfaceSection>
          <SectionHeading
            aside={<Badge tone="orange">{health.visibleCauses.length} active</Badge>}
          >
            Delivery checks
          </SectionHeading>
          <ul className="space-y-1.5">
            {health.visibleCauses.map((cause, index) => (
              <li key={`${cause.kind}-${cause.itemId ?? index}`} className="flex items-start gap-2 text-[13px] cal-tone-orange text-[var(--ce-text)]">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {cause.itemId ? (
                  <button
                    type="button"
                    onClick={() => props.open({ kind: 'item', id: cause.itemId! })}
                    className="text-left underline decoration-[var(--ce-bar)]/50 underline-offset-2 hover:decoration-[var(--ce-bar)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {cause.label}
                  </button>
                ) : (
                  <span>{cause.label}</span>
                )}
              </li>
            ))}
          </ul>
        </SurfaceSection>
      )}

      <SurfaceSection>
        <SectionHeading
          aside={
            editable ? (
              <GhostButton onClick={() => setAdding((value) => !value)}>
                {adding ? 'Close' : 'Add milestone'}
              </GhostButton>
            ) : (
              <span className="text-xs text-fg-3">Original target {formatDate(delivery.originalTargetDate)}</span>
            )
          }
        >
          Milestones
        </SectionHeading>
        {adding && editable && (
          <form onSubmit={submitMilestone} className="space-y-3 rounded-lg border border-border p-3" noValidate>
            <FormError>{milestoneError}</FormError>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_170px]">
              <Field label="Milestone name" htmlFor="milestone-title">
                <input
                  id="milestone-title"
                  className={inputClass}
                  value={draft.title}
                  maxLength={80}
                  placeholder="e.g. Legal review"
                  onChange={(event) => setDraft((d) => ({ ...d, title: event.target.value }))}
                />
              </Field>
              <Field label="Date" htmlFor="milestone-date">
                <input
                  id="milestone-date"
                  type="date"
                  className={inputClass}
                  value={draft.date}
                  onChange={(event) => setDraft((d) => ({ ...d, date: event.target.value }))}
                />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={draft.required}
                onChange={(event) => setDraft((d) => ({ ...d, required: event.target.checked }))}
                className="h-4 w-4 accent-[var(--primary)]"
              />
              Required for handover
            </label>
            <ButtonRow>
              <PrimaryButton type="submit">Save milestone</PrimaryButton>
              <SecondaryButton type="button" onClick={() => setAdding(false)}>
                Cancel
              </SecondaryButton>
            </ButtonRow>
          </form>
        )}
        <FormError>{error}</FormError>
        {delivery.milestones.length === 0 ? (
          <EmptyState>
            No milestones yet. Add a required milestone to gate handover.
          </EmptyState>
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {delivery.milestones.map((milestone) => (
              <div key={milestone.id} className="flex flex-wrap items-center gap-3 py-2.5">
                {milestone.done ? (
                  <CircleCheck className="h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
                ) : (
                  <Circle className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">{milestone.title}</span>
                  <span className="block text-xs tabular-nums text-fg-3">
                    {formatDate(milestone.date)} · {milestone.required ? 'Required' : 'Optional'}
                  </span>
                </span>
                <Badge tone={milestone.done ? 'green' : milestone.required ? 'orange' : 'gray'}>
                  {milestone.done ? 'Reached' : milestone.required ? 'Required' : 'Planned'}
                </Badge>
                {editable && (
                  <GhostButton onClick={() => toggleMilestone(milestone.id, !milestone.done)}>
                    {milestone.done ? 'Reopen milestone' : 'Mark reached'}
                  </GhostButton>
                )}
              </div>
            ))}
          </div>
        )}
        {!editable && delivery.status !== 'active' && (
          <ReadOnlyNote>
            {delivery.status === 'archived'
              ? 'Archived projects are read-only.'
              : 'Accepted projects keep their milestones as a read-only record.'}
          </ReadOnlyNote>
        )}
      </SurfaceSection>

      <SurfaceSection>
        <SectionHeading
          aside={
            <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-fg-3">
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              {formatDate(minDate)} – {formatDate(maxDate)} · Target {formatDate(delivery.targetDate)}
            </span>
          }
        >
          Delivery schedule
        </SectionHeading>
        {deliverables.length === 0 ? (
          <EmptyState>Add work to build your schedule.</EmptyState>
        ) : (
          <div role="table" aria-label="Delivery schedule" className="min-w-0 overflow-x-auto">
            <div role="row" className="hidden min-w-[560px] grid-cols-[minmax(180px,1.2fr)_minmax(160px,2fr)_80px] gap-3 border-b border-border pb-2 text-xs text-fg-3 md:grid">
              <span role="columnheader">Work item</span>
              <span role="columnheader">Duration and dependencies</span>
              <span role="columnheader" className="text-right">Due</span>
            </div>
            {dated.map((item) => {
              const startIso = item.startDate && isValidDate(item.startDate) ? item.startDate : item.dueDate || delivery.targetDate;
              const dueIso = item.dueDate && isValidDate(item.dueDate) ? item.dueDate : startIso;
              const publish = publishDateOf(item, delivery);
              const left = pct(minIso(startIso, dueIso) ?? startIso);
              const right = pct(maxIso(dueIso, publish) ?? dueIso);
              const width = Math.max(2, right - left);
              const done = isItemDone(item, delivery);
              const readiness = computeReadiness(item, allItems, delivery, project.id);
              const late = !done && Boolean(item.dueDate && item.dueDate < today);
              return (
                <div
                  key={item.id}
                  role="row"
                  className="grid min-w-[560px] grid-cols-[minmax(180px,1.2fr)_minmax(160px,2fr)_80px] items-center gap-3 border-b border-border py-2 last:border-b-0"
                >
                  <span role="cell" className="min-w-0">
                    <button
                      type="button"
                      onClick={() => props.open({ kind: 'item', id: item.id })}
                      className="block max-w-full truncate text-left text-sm text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <span className="tabular-nums text-xs text-fg-3">{item.key ?? ''}</span>{' '}
                      {item.title}
                    </button>
                    <span className="block truncate text-xs text-fg-3">
                      {readiness.ready
                        ? `${formatDate(startIso)} – ${formatDate(dueIso)}`
                        : readiness.reasons.join('; ')}
                      {publish ? ` · Publish ${formatDate(publish)}` : ''}
                    </span>
                  </span>
                  <span role="cell" className="relative block h-6 min-w-[160px] rounded bg-muted/60">
                    <span
                      className="absolute inset-y-0 w-px bg-[var(--badge)]/60"
                      style={{ left: `${targetPct}%` }}
                      aria-hidden="true"
                    />
                    <span
                      className={
                        done
                          ? 'absolute top-1 h-4 rounded-sm bg-ok/75'
                          : late || !readiness.ready
                            ? 'absolute top-1 h-4 rounded-sm bg-[var(--ce-bar)]/75 cal-tone-orange'
                            : 'absolute top-1 h-4 rounded-sm bg-[var(--ce-bar)]/75 cal-tone-blue'
                      }
                      style={{ left: `${left}%`, width: `${width}%` }}
                      title={`${itemKeyLabel(item)}: ${formatDate(startIso)} to ${formatDate(dueIso)}`}
                    />
                  </span>
                  <span role="cell" className="text-right text-xs tabular-nums text-fg-2">
                    {formatDate(item.dueDate)}
                  </span>
                </div>
              );
            })}
            {unscheduled.length > 0 && (
              <div role="row" className="pt-3">
                <div role="cell">
                  <p className="text-xs font-medium text-fg-3">Unscheduled</p>
                  <ul className="mt-1 space-y-1">
                    {unscheduled.map((item: TaskItem) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => props.open({ kind: 'item', id: item.id })}
                          className="text-left text-sm text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          {itemKeyLabel(item)} · {item.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}
        <p className="text-xs text-fg-3">
          The target line is {formatDate(delivery.targetDate)}. Derived schedules and publication dates do not shift automatically when the target changes.
        </p>
      </SurfaceSection>
    </div>
  );
};
