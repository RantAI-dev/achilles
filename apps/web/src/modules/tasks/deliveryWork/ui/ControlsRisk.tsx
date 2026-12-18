import React, { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { formatDate } from '../dates';
import {
  addManualRisk,
  reopenManualRisk,
  resolveManualRisk,
  validateRiskInput,
  type RiskInput,
} from '../controls';
import {
  Badge,
  ButtonRow,
  DialogShell,
  Field,
  FormError,
  GhostButton,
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
import type { RiskLevel } from '../types';

export const ControlsRisk: React.FC<ProjectTabProps> = (tab) => {
  const { project, delivery, access, current, users, health, today, commit } = tab;
  const editable = access.canManage && delivery.status === 'active';
  const active = delivery.status === 'active';
  const assignable = users.filter((user) => user.orgRole !== 'guest');
  const [logOpen, setLogOpen] = useState(false);
  const [draft, setDraft] = useState<RiskInput>({
    title: '',
    ownerId: project.leadId,
    severity: 'Medium',
    mitigation: '',
    targetDate: today,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [riskError, setRiskError] = useState('');

  const openLog = () => {
    setDraft({
      title: '',
      ownerId: project.leadId,
      severity: 'Medium',
      mitigation: '',
      targetDate: delivery.targetDate,
    });
    setErrors({});
    setFormError('');
    setLogOpen(true);
  };

  const submitRisk = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    setErrors({});
    if (!editable) {
      setFormError('This project is read-only.');
      return;
    }
    const valid = validateRiskInput(draft, users);
    if (!valid.ok) {
      setErrors(valid.errors);
      setFormError(Object.values(valid.errors)[0] ?? 'Check the risk fields.');
      return;
    }
    commit((currentDelivery) => addManualRisk(currentDelivery, valid.value, current.id));
    setLogOpen(false);
  };

  const canHandleRisk = (ownerId: string) =>
    active && (access.canManage || ownerId === current.id);

  const submitResolve = (event: React.FormEvent) => {
    event.preventDefault();
    if (!resolvingId) return;
    setRiskError('');
    const result = resolveManualRisk(delivery, resolvingId, resolutionNote, current.id, {
      canManage: access.canManage,
    });
    if (!result.ok) {
      setRiskError(result.error);
      return;
    }
    commit(() => result.value);
    setResolvingId(null);
    setResolutionNote('');
  };

  const reopenRisk = (riskId: string) => {
    setRiskError('');
    const result = reopenManualRisk(delivery, riskId, current.id, { canManage: access.canManage });
    if (!result.ok) {
      setRiskError(result.error);
      return;
    }
    commit(() => result.value);
  };

  const nameOf = (id: string) => users.find((user) => user.id === id)?.name ?? 'Unknown user';

  return (
    <SurfaceSection>
      <SectionHeading
        aside={editable ? <GhostButton onClick={openLog}>Log risk</GhostButton> : undefined}
      >
        Risk register
      </SectionHeading>
      <FormError>{riskError}</FormError>
      {delivery.risks.length === 0 ? (
        <p className="text-sm text-fg-2">No manual risks recorded.</p>
      ) : (
        <ul className="space-y-2">
          {delivery.risks.map((risk) => (
            <li key={risk.id} className="space-y-2 rounded-lg border border-border px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{risk.title}</span>
                <Badge tone={risk.severity === 'High' ? 'red' : risk.severity === 'Medium' ? 'orange' : 'blue'}>
                  {risk.severity}
                </Badge>
                <Badge tone={risk.resolved ? 'green' : 'gray'}>{risk.resolved ? 'Resolved' : 'Open'}</Badge>
              </div>
              <p className="text-[13px] text-fg-2">{risk.mitigation}</p>
              <p className="text-xs text-fg-3">
                Owner {nameOf(risk.ownerId)} · Review {formatDate(risk.targetDate)}
              </p>
              {risk.resolved && (
                <p className="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-fg-2">
                  Resolution: {risk.resolutionNote}
                  {risk.resolvedBy ? ` · ${nameOf(risk.resolvedBy)}` : ''}
                  {risk.resolvedAt ? ` · ${formatDate(risk.resolvedAt.slice(0, 10))}` : ''}
                </p>
              )}
              {canHandleRisk(risk.ownerId) && (
                <div>
                  {risk.resolved ? (
                    <GhostButton onClick={() => reopenRisk(risk.id)}>Reopen risk</GhostButton>
                  ) : (
                    <GhostButton
                      onClick={() => {
                        setResolvingId(risk.id);
                        setResolutionNote('');
                        setRiskError('');
                      }}
                    >
                      Resolve risk
                    </GhostButton>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {health.visibleCauses.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <p className="text-xs font-medium text-fg-2">System delivery checks</p>
          <ul className="space-y-1">
            {health.visibleCauses.map((cause, index) => (
              <li key={`${cause.kind}-${index}`} className="text-xs cal-tone-orange text-[var(--ce-text)]">
                {cause.label}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!editable && (
        <ReadOnlyNote>
          {delivery.status === 'archived'
            ? 'Archived projects are read-only.'
            : delivery.status === 'accepted'
              ? 'Accepted projects keep the risk register read-only.'
              : 'Only the project lead can log risks.'}
        </ReadOnlyNote>
      )}

      <DialogShell
        open={logOpen}
        onOpenChange={setLogOpen}
        title="New risk"
        description="Manual risks stay until the owner or lead records a resolution."
      >
        <form onSubmit={submitRisk} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          <Field label="Risk" htmlFor="risk-title" error={errors.title}>
            <input
              id="risk-title"
              className={inputClass}
              value={draft.title}
              maxLength={120}
              placeholder="What might prevent delivery?"
              onChange={(event) => setDraft((d) => ({ ...d, title: event.target.value }))}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Severity" htmlFor="risk-severity" error={errors.severity}>
              <select
                id="risk-severity"
                className={selectClass}
                value={draft.severity}
                onChange={(event) => setDraft((d) => ({ ...d, severity: event.target.value as RiskLevel }))}
              >
                <option value="Low">Low</option>
                <option value="Medium">Medium</option>
                <option value="High">High</option>
              </select>
            </Field>
            <Field label="Owner" htmlFor="risk-owner" error={errors.ownerId}>
              <select
                id="risk-owner"
                className={selectClass}
                value={draft.ownerId}
                onChange={(event) => setDraft((d) => ({ ...d, ownerId: event.target.value }))}
              >
                {assignable.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Review date" htmlFor="risk-date" error={errors.targetDate}>
            <input
              id="risk-date"
              type="date"
              className={inputClass}
              value={draft.targetDate}
              onChange={(event) => setDraft((d) => ({ ...d, targetDate: event.target.value }))}
            />
          </Field>
          <Field label="Mitigation" htmlFor="risk-mitigation" error={errors.mitigation}>
            <textarea
              id="risk-mitigation"
              className={textareaClass}
              value={draft.mitigation}
              maxLength={500}
              placeholder="What can reduce this risk?"
              onChange={(event) => setDraft((d) => ({ ...d, mitigation: event.target.value }))}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setLogOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Save risk</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>

      <DialogShell
        open={resolvingId !== null}
        onOpenChange={(open) => {
          if (!open) setResolvingId(null);
        }}
        title="Resolve risk"
        description="The resolution note is kept with the risk record."
      >
        <form onSubmit={submitResolve} className="space-y-4" noValidate>
          <FormError>{riskError}</FormError>
          <Field label="Resolution note" htmlFor="risk-resolution">
            <textarea
              id="risk-resolution"
              className={textareaClass}
              value={resolutionNote}
              maxLength={500}
              onChange={(event) => setResolutionNote(event.target.value)}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton
              type="button"
              onClick={() => {
                setResolvingId(null);
                setRiskError('');
              }}
            >
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Save resolution</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>
    </SurfaceSection>
  );
};
