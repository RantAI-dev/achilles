import React, { useEffect, useState } from 'react';
import { Database, ExternalLink } from 'lucide-react';
import { formatDate } from '../dates';
import { recordOutcome, saveOutcomeConfig, targetMet } from '../controls';
import {
  Badge,
  ButtonRow,
  DialogShell,
  EmptyState,
  Field,
  FormError,
  GhostButton,
  ProgressBar,
  PrimaryButton,
  ReadOnlyNote,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
  inputClass,
  selectClass,
  textareaClass,
} from './shared';
import type { ProjectTabProps } from './context';

function measureValue(value: number | null, unit: '%' | 'count'): string {
  if (value === null) return '—';
  return `${value.toLocaleString('en-US')}${unit === '%' ? '%' : ''}`;
}

export const ProjectResultsTab: React.FC<ProjectTabProps> = (tab) => {
  const { props, project, delivery, access, current, users, commit, health, onNavigateTab } = tab;
  const outcome = delivery.outcome;
  const archived = delivery.status === 'archived';
  const canRecord =
    !archived &&
    current.orgRole !== 'guest' &&
    (access.canManage || outcome.ownerId === current.id);
  const canConfigure =
    !archived &&
    access.canManage &&
    !(delivery.status === 'accepted' && outcome.observations.length > 0);
  const owner = users.find((user) => user.id === outcome.ownerId);

  const [configOpen, setConfigOpen] = useState(false);
  const [recordOpen, setRecordOpen] = useState(false);
  const [configDraft, setConfigDraft] = useState({
    label: outcome.label,
    unit: outcome.unit,
    baseline: String(outcome.baseline),
    target: String(outcome.target),
    reviewDate: outcome.reviewDate,
  });
  const [recordDraft, setRecordDraft] = useState({ actual: '', source: '', learning: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (configOpen) {
      setConfigDraft({
        label: outcome.label,
        unit: outcome.unit,
        baseline: String(outcome.baseline),
        target: String(outcome.target),
        reviewDate: outcome.reviewDate,
      });
      setErrors({});
      setFormError('');
    }
  }, [configOpen, outcome.label, outcome.unit, outcome.baseline, outcome.target, outcome.reviewDate]);

  useEffect(() => {
    if (recordOpen) {
      setRecordDraft({ actual: '', source: '', learning: '' });
      setErrors({});
      setFormError('');
    }
  }, [recordOpen]);

  const submitConfig = (event: React.FormEvent) => {
    event.preventDefault();
    const result = saveOutcomeConfig(delivery, configDraft, current.id);
    if (!result.ok) {
      setFormError(result.error);
      setErrors(result.errors ?? {});
      return;
    }
    commit(() => result.value);
    setConfigOpen(false);
  };

  const submitRecord = (event: React.FormEvent) => {
    event.preventDefault();
    const result = recordOutcome(delivery, {
      actual: recordDraft.actual,
      source: recordDraft.source,
      learning: recordDraft.learning,
      actorId: current.id,
    });
    if (!result.ok) {
      setFormError(result.error);
      setErrors(result.errors ?? {});
      return;
    }
    commit(() => result.value);
    setRecordOpen(false);
  };

  const met = targetMet(outcome);
  const max = Math.max(
    Math.abs(outcome.baseline),
    Math.abs(outcome.target),
    Math.abs(outcome.actual ?? 0),
    1
  );
  const bars = [
    { label: 'Baseline', value: outcome.baseline, tone: 'slate' },
    { label: 'Target', value: outcome.target, tone: 'blue' },
    { label: 'Actual', value: outcome.actual, tone: met === null ? 'slate' : met ? 'green' : 'orange' },
  ] as const;

  return (
    <div className="space-y-2">
      <SurfaceSection>
        <SectionHeading
          aside={
            outcome.label ? (
              <>
                {met !== null && (
                  <Badge tone={met ? 'green' : 'orange'}>{met ? 'Target reached' : 'Target missed'}</Badge>
                )}
                {canConfigure && (
                  <GhostButton onClick={() => setConfigOpen(true)}>Edit metric</GhostButton>
                )}
              </>
            ) : canConfigure ? (
              <GhostButton onClick={() => setConfigOpen(true)}>Set a metric</GhostButton>
            ) : undefined
          }
        >
          {outcome.label || 'Success metric'}
        </SectionHeading>
        {!outcome.label ? (
          <EmptyState
            action={
              canConfigure ? (
                <SecondaryButton onClick={() => setConfigOpen(true)}>Set a metric</SecondaryButton>
              ) : undefined
            }
          >
            Define the result this project should achieve. Delivery progress and business impact are
            tracked separately.
          </EmptyState>
        ) : (
          <>
            <p className="text-sm text-fg-2">
              Owned by {owner?.name ?? 'the project lead'} · Review {formatDate(outcome.reviewDate)}
            </p>
            <div className="space-y-2.5 pt-1">
              {bars.map((bar) => (
                <div key={bar.label} className="grid grid-cols-[72px_minmax(0,1fr)_84px] items-center gap-3">
                  <span className="text-xs text-fg-3">{bar.label}</span>
                  <span className="h-2 overflow-hidden rounded-full bg-muted">
                    <span
                      className={
                        bar.tone === 'green'
                          ? 'block h-full rounded-full bg-ok'
                          : bar.tone === 'blue'
                            ? 'block h-full rounded-full bg-[var(--ce-bar)] cal-tone-blue'
                            : bar.tone === 'orange'
                              ? 'block h-full rounded-full bg-[var(--ce-bar)] cal-tone-orange'
                              : 'block h-full rounded-full bg-fg-3'
                      }
                      style={{ width: `${Math.min(100, (Math.abs(bar.value ?? 0) / max) * 100)}%` }}
                    />
                  </span>
                  <span className="text-right text-sm font-medium tabular-nums text-foreground">
                    {measureValue(bar.value, outcome.unit)}
                  </span>
                </div>
              ))}
            </div>
            {outcome.actual !== null ? (
              <div className="space-y-2 rounded-lg border border-border px-3 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">{outcome.source}</p>
                  {outcome.unit === '%' && (
                    <span className="text-xs tabular-nums text-fg-3">
                      {outcome.actual >= outcome.target ? '+' : '−'}
                      {Math.abs(Math.round((outcome.actual - outcome.target) * 10) / 10)} pp vs target
                    </span>
                  )}
                </div>
                {outcome.learning && <p className="text-sm text-fg-2">{outcome.learning}</p>}
                {canRecord && (
                  <SecondaryButton onClick={() => setRecordOpen(true)}>Record another result</SecondaryButton>
                )}
              </div>
            ) : (
              <div className="pt-1">
                {canRecord ? (
                  <PrimaryButton onClick={() => setRecordOpen(true)}>Record result</PrimaryButton>
                ) : (
                  <ReadOnlyNote>
                    {archived
                      ? 'Archived projects are read-only.'
                      : 'Only the metric owner or project lead can record results.'}
                  </ReadOnlyNote>
                )}
              </div>
            )}
          </>
        )}
        {!outcome.label && !canConfigure && archived && <ReadOnlyNote>Archived projects are read-only.</ReadOnlyNote>}
      </SurfaceSection>

      {outcome.observations.length > 0 && (
        <SurfaceSection>
          <SectionHeading>Observations</SectionHeading>
          <ul className="divide-y divide-border border-y border-border">
            {[...outcome.observations].reverse().map((observation) => (
              <li key={observation.id} className="space-y-1 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium tabular-nums text-foreground">
                    {measureValue(observation.actual, outcome.unit)}
                  </span>
                  <span className="text-xs text-fg-3">on {formatDate(observation.observedOn)}</span>
                  <span className="text-xs text-fg-3">· {observation.source}</span>
                </div>
                {observation.learning && <p className="text-xs text-fg-2">{observation.learning}</p>}
              </li>
            ))}
          </ul>
        </SurfaceSection>
      )}

      <SurfaceSection>
        <SectionHeading
          aside={
            <GhostButton onClick={() => props.open({ kind: 'dashboard', context: `project:${project.id}` })}>
              <Database className="h-3.5 w-3.5" aria-hidden="true" />
              Open dashboard
            </GhostButton>
          }
        >
          Delivery
        </SectionHeading>
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={health.health === 'At risk' ? 'orange' : health.health === 'Accepted' ? 'green' : 'gray'}>
            {health.health}
          </Badge>
          <ProgressBar done={health.progress.done} total={health.progress.total} />
          <span className="text-xs text-fg-3">
            {delivery.status === 'accepted'
              ? `Accepted by ${users.find((user) => user.id === delivery.handover.decidedBy)?.name ?? delivery.handover.receiverId}`
              : 'Delivery progress and business impact are tracked separately.'}
          </span>
        </div>
        <ButtonRow>
          <SecondaryButton onClick={() => onNavigateTab('controls')}>
            {delivery.status === 'accepted' ? 'View handover' : 'Review handover'}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </SecondaryButton>
        </ButtonRow>
      </SurfaceSection>

      <DialogShell
        open={configOpen}
        onOpenChange={setConfigOpen}
        title="Success metric"
        description="Baseline to target; a target below the baseline measures a reduction."
      >
        <form onSubmit={submitConfig} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          <Field label="Measure" htmlFor="metric-label" error={errors.label}>
            <input
              id="metric-label"
              className={inputClass}
              value={configDraft.label}
              maxLength={80}
              placeholder="e.g. Demo requests"
              onChange={(event) => setConfigDraft((d) => ({ ...d, label: event.target.value }))}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Unit" htmlFor="metric-unit" error={errors.unit}>
              <select
                id="metric-unit"
                className={selectClass}
                value={configDraft.unit}
                onChange={(event) =>
                  setConfigDraft((d) => ({ ...d, unit: event.target.value as '%' | 'count' }))
                }
              >
                <option value="count">Count</option>
                <option value="%">Percentage (%)</option>
              </select>
            </Field>
            <Field label="Baseline" htmlFor="metric-baseline" error={errors.baseline}>
              <input
                id="metric-baseline"
                inputMode="decimal"
                className={inputClass}
                value={configDraft.baseline}
                onChange={(event) => setConfigDraft((d) => ({ ...d, baseline: event.target.value }))}
              />
            </Field>
            <Field label="Target" htmlFor="metric-target" error={errors.target}>
              <input
                id="metric-target"
                inputMode="decimal"
                className={inputClass}
                value={configDraft.target}
                onChange={(event) => setConfigDraft((d) => ({ ...d, target: event.target.value }))}
              />
            </Field>
          </div>
          <Field label="Review date" htmlFor="metric-review" error={errors.reviewDate}>
            <input
              id="metric-review"
              type="date"
              className={inputClass}
              value={configDraft.reviewDate}
              onChange={(event) => setConfigDraft((d) => ({ ...d, reviewDate: event.target.value }))}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setConfigOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Save metric</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>

      <DialogShell
        open={recordOpen}
        onOpenChange={setRecordOpen}
        title="Record result"
        description={`${outcome.label}${outcome.unit === '%' ? ' (%)' : ''}`}
      >
        <form onSubmit={submitRecord} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          <Field
            label="Actual"
            htmlFor="result-actual"
            error={errors.actual}
            hint={outcome.unit === '%' ? 'Between 0 and 100.' : undefined}
          >
            <input
              id="result-actual"
              inputMode="decimal"
              className={inputClass}
              value={recordDraft.actual}
              onChange={(event) => setRecordDraft((d) => ({ ...d, actual: event.target.value }))}
            />
          </Field>
          <Field label="Source" htmlFor="result-source" error={errors.source}>
            <input
              id="result-source"
              className={inputClass}
              value={recordDraft.source}
              maxLength={160}
              placeholder="e.g. Base · Campaign report"
              onChange={(event) => setRecordDraft((d) => ({ ...d, source: event.target.value }))}
            />
          </Field>
          <Field label="Learning or next action" htmlFor="result-learning" error={errors.learning}>
            <textarea
              id="result-learning"
              className={textareaClass}
              value={recordDraft.learning}
              maxLength={500}
              onChange={(event) => setRecordDraft((d) => ({ ...d, learning: event.target.value }))}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setRecordOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Save result</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>
    </div>
  );
};
