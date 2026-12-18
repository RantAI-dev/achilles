import React, { useState } from 'react';
import { History } from 'lucide-react';
import { formatDate, formatDateLong, isValidDate } from '../dates';
import { changeTarget, targetChangeImpact } from '../lifecycle';
import {
  ButtonRow,
  DialogShell,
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
  textareaClass,
} from './shared';
import type { ProjectTabProps } from './context';

export const ControlsBaseline: React.FC<ProjectTabProps> = (tab) => {
  const { project, allItems, delivery, access, current, users, commit } = tab;
  const editable = access.canManage && delivery.status === 'active';
  const [open, setOpen] = useState(false);
  const [newDate, setNewDate] = useState(delivery.targetDate);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const startChange = () => {
    setNewDate(delivery.targetDate);
    setReason('');
    setError('');
    setOpen(true);
  };

  const impact = isValidDate(newDate)
    ? targetChangeImpact(project.id, allItems, delivery, newDate)
    : { items: [], milestones: [], publications: [], dependencies: [] };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    const result = changeTarget(delivery, { newDate, reason, actorId: current.id });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    commit(() => result.value);
    setOpen(false);
  };

  const nameOf = (id: string) => users.find((user) => user.id === id)?.name ?? 'Unknown user';

  return (
    <SurfaceSection>
      <SectionHeading
        aside={
          editable ? (
            <GhostButton onClick={startChange}>Change target</GhostButton>
          ) : (
            <span className="text-xs text-fg-3">Baseline is locked</span>
          )
        }
      >
        Delivery baseline
      </SectionHeading>
      <dl className="grid gap-2 text-[13px] sm:grid-cols-2">
        <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <dt className="text-fg-3">Original target</dt>
          <dd className="tabular-nums text-foreground">{formatDate(delivery.originalTargetDate)}</dd>
        </div>
        <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <dt className="text-fg-3">Current target</dt>
          <dd className="tabular-nums font-medium text-foreground">{formatDate(delivery.targetDate)}</dd>
        </div>
      </dl>
      {delivery.targetChanges.length === 0 ? (
        <p className="text-xs text-fg-3">The original target is still the delivery baseline.</p>
      ) : (
        <ul className="space-y-2">
          {delivery.targetChanges.map((change) => (
            <li key={change.id} className="rounded-md border border-border px-3 py-2">
              <p className="text-sm font-medium tabular-nums text-foreground">
                {formatDate(change.from)} → {formatDate(change.to)}
              </p>
              <p className="text-xs text-fg-2">{change.reason}</p>
              <p className="mt-1 text-xs text-fg-3">
                {nameOf(change.actorId)} · {formatDate(change.at.slice(0, 10))}
              </p>
            </li>
          ))}
        </ul>
      )}
      {!editable && (
        <ReadOnlyNote>
          {delivery.status === 'archived'
            ? 'Archived projects are read-only.'
            : delivery.status === 'accepted'
              ? 'Accepted projects keep their target baseline and change log read-only.'
              : 'Only the project lead can change the delivery target.'}
        </ReadOnlyNote>
      )}
      {delivery.history.length > 0 && (
        <details className="pt-1">
          <summary className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-fg-2 hover:text-foreground">
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            Change log · {delivery.history.length} entr{delivery.history.length === 1 ? 'y' : 'ies'}
          </summary>
          <ul className="mt-2 space-y-1.5 border-l border-border pl-3">
            {delivery.history.slice(0, 20).map((entry) => (
              <li key={entry.id} className="text-xs text-fg-2">
                <span className="font-medium text-foreground">{entry.action}</span> · {entry.detail}
                <span className="block text-fg-3">
                  {nameOf(entry.actorId)} · {formatDate(entry.at.slice(0, 10))}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <DialogShell
        open={open}
        onOpenChange={setOpen}
        title="Change target"
        description="Individual due dates, milestones and publication dates do not shift automatically."
      >
        <form onSubmit={submit} className="space-y-4" noValidate>
          <FormError>{error}</FormError>
          <Field label="New target" htmlFor="target-new" hint={formatDateLong(newDate)}>
            <input
              id="target-new"
              type="date"
              className={inputClass}
              value={newDate}
              onChange={(event) => setNewDate(event.target.value)}
            />
          </Field>
          <Field
            label="Reason"
            htmlFor="target-reason"
            hint="Required. Recorded with the previous target, new target, actor and time."
          >
            <textarea
              id="target-reason"
              className={textareaClass}
              value={reason}
              maxLength={500}
              placeholder="Why does this date need to change?"
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          {isValidDate(newDate) && newDate !== delivery.targetDate && (
            <div className="space-y-2 rounded-md border border-border p-3">
              <p className="text-xs font-medium text-foreground">Impact preview</p>
              <p className="text-xs text-fg-2">
                {impact.items.length} open item{impact.items.length === 1 ? '' : 's'}, {impact.milestones.length} milestone{impact.milestones.length === 1 ? '' : 's'}, {impact.publications.length} publication{impact.publications.length === 1 ? '' : 's'}, and {impact.dependencies.length} dependenc{impact.dependencies.length === 1 ? 'y' : 'ies'} fall after the new target.
              </p>
              {[...impact.items, ...impact.milestones, ...impact.publications, ...impact.dependencies].length === 0 ? (
                <EmptyState>No tracked dates fall after the new target.</EmptyState>
              ) : (
                <ul className="max-h-36 space-y-1 overflow-y-auto text-xs text-fg-2">
                  {impact.items.map((entry) => (
                    <li key={`item-${entry.id}`}>{entry.title} · {formatDate(entry.date)}</li>
                  ))}
                  {impact.milestones.map((entry) => (
                    <li key={`ms-${entry.id}`}>Milestone: {entry.title} · {formatDate(entry.date)}</li>
                  ))}
                  {impact.publications.map((entry) => (
                    <li key={`pub-${entry.id}`}>Publication: {entry.title} · {formatDate(entry.date)}</li>
                  ))}
                  {impact.dependencies.map((entry, index) => (
                    <li key={`dep-${entry.id}-${index}`}>{entry.title} · {formatDate(entry.date)}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Confirm change</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>
    </SurfaceSection>
  );
};
