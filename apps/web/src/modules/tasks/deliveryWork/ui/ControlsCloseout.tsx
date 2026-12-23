import React, { useState } from 'react';
import { Archive, CheckCircle2, Lock, RotateCcw, Undo2 } from 'lucide-react';
import { canManageProject } from '../../../../lib/permissions';
import { useAchilles } from '../../../../store/AchillesContext';
import { formatDate, nowIso } from '../dates';
import {
  acceptHandover,
  archiveDelivery,
  handoverBlockers,
  hasResidualRisks,
  reopenDelivery,
  restoreDelivery,
  returnHandover,
  submitHandover,
} from '../lifecycle';
import { linkedProductKeys } from '../permissions';
import {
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

export const ControlsCloseout: React.FC<ProjectTabProps> = (tab) => {
  const { props, project, allItems, delivery, access, current, users, orgTeams, commit } = tab;
  const { updateProject } = useAchilles();
  const linked = linkedProductKeys(props.teams, project.id);
  const hasLinkedProducts = linked.length > 0 || project.key === 'Q4L';
  const residual = hasResidualRisks(delivery);
  const blockers = handoverBlockers({
    projectId: project.id,
    allItems,
    delivery,
    hasLinkedProducts,
  });
  const archived = delivery.status === 'archived' || project.status === 'archived';
  const accepted = delivery.status === 'accepted' && !archived;
  const active = delivery.status === 'active' && !archived;
  const assignable = users.filter((user) => user.orgRole !== 'guest');
  const defaultReceiver =
    assignable.find((user) => user.id === delivery.handover.receiverId)?.id ??
    assignable.find((user) => user.id === project.leadId)?.id ??
    assignable[0]?.id ??
    current.id;

  const [handoverOpen, setHandoverOpen] = useState(false);
  const [receiverId, setReceiverId] = useState(defaultReceiver);
  const [packageSummary, setPackageSummary] = useState(delivery.handover.packageSummary);
  const [evidence, setEvidence] = useState(delivery.handover.evidence);
  const [residualAccepted, setResidualAccepted] = useState(delivery.handover.residualRiskAccepted);
  const [releaseConfirmed, setReleaseConfirmed] = useState(delivery.handover.releaseConfirmed);
  const [formError, setFormError] = useState('');

  const [returnOpen, setReturnOpen] = useState(false);
  const [returnReason, setReturnReason] = useState('');
  const [returnError, setReturnError] = useState('');
  const [actionError, setActionError] = useState('');

  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenError, setReopenError] = useState('');

  const openHandover = () => {
    setReceiverId(defaultReceiver);
    setPackageSummary(delivery.handover.packageSummary);
    setEvidence(delivery.handover.evidence);
    setResidualAccepted(delivery.handover.residualRiskAccepted);
    setReleaseConfirmed(delivery.handover.releaseConfirmed);
    setFormError('');
    setHandoverOpen(true);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    const result = submitHandover(delivery, blockers, {
      receiverId,
      packageSummary,
      evidence,
      residualRiskAccepted: residualAccepted,
      releaseConfirmed,
      actorId: current.id,
      hasLinkedProducts,
      users,
    });
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    commit(() => result.value);
    setHandoverOpen(false);
  };

  const accept = () => {
    setActionError('');
    const result = acceptHandover(delivery, current.id);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    commit(() => result.value);
  };

  const proceedReturn = (event: React.FormEvent) => {
    event.preventDefault();
    setReturnError('');
    const result = returnHandover(delivery, current.id, returnReason);
    if (!result.ok) {
      setReturnError(result.error);
      return;
    }
    commit(() => result.value);
    setReturnOpen(false);
    setReturnReason('');
  };

  const archive = () => {
    setActionError('');
    const result = archiveDelivery(delivery, current.id);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    commit(() => result.value);
    if (canManageProject(current, project, orgTeams)) {
      updateProject(project.id, { status: 'archived' });
    }
  };

  const restore = () => {
    setActionError('');
    const result = restoreDelivery(delivery, current.id);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    commit(() => result.value);
    if (canManageProject(current, project, orgTeams) && project.status === 'archived') {
      updateProject(project.id, { status: 'active' });
    }
  };

  const proceedReopen = (event: React.FormEvent) => {
    event.preventDefault();
    setReopenError('');
    const result = reopenDelivery(delivery, reopenReason, current.id, nowIso());
    if (!result.ok) {
      setReopenError(result.error);
      return;
    }
    commit(() => result.value);
    setReopenOpen(false);
    setReopenReason('');
  };

  const nameOf = (id?: string) => users.find((user) => user.id === id)?.name ?? id ?? 'Unknown user';

  return (
    <SurfaceSection>
      <SectionHeading>Closeout</SectionHeading>
      <FormError>{actionError}</FormError>

      {active && delivery.handover.status === 'none' && (
        <div className="space-y-2">
          {blockers.length > 0 ? (
            <div className="rounded-md border border-border px-3 py-2">
              <p className="text-xs font-medium text-fg-2">Handover blockers</p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-fg-2">
                {blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-fg-2">Deliverables and required approvals are ready for handover.</p>
          )}
          {access.canManage ? (
            <SecondaryButton onClick={openHandover}>Review handover</SecondaryButton>
          ) : (
            <ReadOnlyNote>Only the project lead can submit the handover package.</ReadOnlyNote>
          )}
          {residual && <p className="text-xs text-fg-3">Open risks require written acceptance from the receiver.</p>}
          {hasLinkedProducts && (
            <p className="text-xs text-fg-3">Launching a linked product requires separate release confirmation.</p>
          )}
        </div>
      )}

      {active && delivery.handover.status === 'returned' && (
        <div className="space-y-2">
          <div className="rounded-md border border-border px-3 py-2">
            <p className="text-sm font-medium text-foreground">Handover returned for changes</p>
            <p className="text-xs text-fg-2">
              {delivery.handover.history.at(-1)?.note ?? 'The receiver requested changes.'}
            </p>
          </div>
          {blockers.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-xs text-fg-2">
              {blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          )}
          {access.canManage ? (
            <SecondaryButton onClick={openHandover}>Resubmit handover</SecondaryButton>
          ) : (
            <ReadOnlyNote>Only the project lead can resubmit the handover package.</ReadOnlyNote>
          )}
        </div>
      )}

      {active && delivery.handover.status === 'submitted' && (
        <div className="space-y-3 rounded-lg border border-border px-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-fg-3" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">Handover submitted for review</p>
          </div>
          <dl className="space-y-1 text-xs text-fg-2">
            <div>
              <dt className="inline text-fg-3">Accepted by: </dt>
              <dd className="inline">{nameOf(delivery.handover.receiverId)}</dd>
            </div>
            <div>
              <dt className="inline text-fg-3">Submitted by: </dt>
              <dd className="inline">
                {nameOf(delivery.handover.submittedBy)} · {formatDate(delivery.handover.submittedAt?.slice(0, 10))}
              </dd>
            </div>
            <div>
              <dt className="inline text-fg-3">Package: </dt>
              <dd className="inline">{delivery.handover.packageSummary}</dd>
            </div>
            {delivery.handover.evidence && (
              <div>
                <dt className="inline text-fg-3">Evidence: </dt>
                <dd className="inline">{delivery.handover.evidence}</dd>
              </div>
            )}
          </dl>
          {current.id === delivery.handover.receiverId ? (
            <div className="space-y-2">
              {returnOpen ? (
                <form onSubmit={proceedReturn} className="space-y-2" noValidate>
                  <FormError>{returnError}</FormError>
                  <Field label="Return reason" htmlFor="handover-return-reason">
                    <textarea
                      id="handover-return-reason"
                      className={textareaClass}
                      value={returnReason}
                      maxLength={500}
                      onChange={(event) => setReturnReason(event.target.value)}
                    />
                  </Field>
                  <ButtonRow>
                    <SecondaryButton type="submit">Return handover</SecondaryButton>
                    <GhostButton type="button" className="text-fg-2 hover:text-foreground" onClick={() => setReturnOpen(false)}>
                      Cancel
                    </GhostButton>
                  </ButtonRow>
                </form>
              ) : (
                <ButtonRow>
                  <PrimaryButton onClick={accept}>Accept handover</PrimaryButton>
                  <SecondaryButton onClick={() => setReturnOpen(true)}>Return for changes</SecondaryButton>
                </ButtonRow>
              )}
            </div>
          ) : (
            <ReadOnlyNote>
              Waiting for {nameOf(delivery.handover.receiverId)} to accept or return the handover.
            </ReadOnlyNote>
          )}
        </div>
      )}

      {accepted && (
        <div className="space-y-3 rounded-lg border border-border px-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Lock className="h-4 w-4 text-fg-3" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">Project accepted</p>
          </div>
          <p className="text-sm text-fg-2">
            Accepted by {nameOf(delivery.handover.decidedBy ?? delivery.handover.receiverId)}
            {delivery.handover.decidedAt ? ` on ${formatDate(delivery.handover.decidedAt.slice(0, 10))}` : ''}.
          </p>
          {delivery.handover.resultSummary && <p className="text-xs text-fg-2">{delivery.handover.resultSummary}</p>}
          {access.canManage && (
            <ButtonRow>
              <SecondaryButton onClick={() => setReopenOpen(true)}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Reopen project
              </SecondaryButton>
              <SecondaryButton onClick={archive}>
                <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                Archive project
              </SecondaryButton>
            </ButtonRow>
          )}
        </div>
      )}

      {archived && (
        <div className="space-y-3 rounded-lg border border-border px-3 py-3">
          <p className="text-sm font-medium text-foreground">Archived</p>
          <p className="text-xs text-fg-2">
            This project is hidden from active portfolio lists and delivery is read-only. Restoring returns it to Accepted.
          </p>
          {access.canManage ? (
            <SecondaryButton onClick={restore}>
              <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
              Restore to portfolio
            </SecondaryButton>
          ) : (
            <ReadOnlyNote>Only the project lead can restore this project.</ReadOnlyNote>
          )}
        </div>
      )}

      {!active && !accepted && !archived && <ReadOnlyNote>Project delivery is read-only.</ReadOnlyNote>}

      <DialogShell
        open={handoverOpen}
        onOpenChange={setHandoverOpen}
        title="Review handover"
        description="The designated receiver accepts the package or returns it with a reason."
      >
        <form onSubmit={submit} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          {blockers.length > 0 && (
            <div className="rounded-md border border-border px-3 py-2">
              <p className="text-xs font-medium text-fg-2">Complete these checks before submitting</p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-fg-2">
                {blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            </div>
          )}
          <Field label="Accepted by" htmlFor="handover-receiver">
            <select
              id="handover-receiver"
              className={selectClass}
              value={receiverId}
              onChange={(event) => setReceiverId(event.target.value)}
            >
              {assignable.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Package summary" htmlFor="handover-summary" hint="What was delivered?">
            <textarea
              id="handover-summary"
              className={textareaClass}
              value={packageSummary}
              maxLength={500}
              onChange={(event) => setPackageSummary(event.target.value)}
            />
          </Field>
          <Field label="Evidence" htmlFor="handover-evidence" hint="Optional link or reference to supporting evidence.">
            <input
              id="handover-evidence"
              className={inputClass}
              value={evidence}
              maxLength={500}
              onChange={(event) => setEvidence(event.target.value)}
            />
          </Field>
          {residual && (
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={residualAccepted}
                onChange={(event) => setResidualAccepted(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
              />
              <span>The receiver accepts the residual risks in writing.</span>
            </label>
          )}
          {hasLinkedProducts && (
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={releaseConfirmed}
                onChange={(event) => setReleaseConfirmed(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
              />
              <span>Confirm the product release separately for this handover.</span>
            </label>
          )}
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setHandoverOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Submit handover</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>

      <DialogShell
        open={reopenOpen}
        onOpenChange={setReopenOpen}
        title="Reopen project"
        description="Reopening requires a reason and re-evaluates scope and permissions. Milestones and versions are kept."
      >
        <form onSubmit={proceedReopen} className="space-y-4" noValidate>
          <FormError>{reopenError}</FormError>
          <Field label="Reason" htmlFor="reopen-reason">
            <textarea
              id="reopen-reason"
              className={textareaClass}
              value={reopenReason}
              maxLength={500}
              onChange={(event) => setReopenReason(event.target.value)}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setReopenOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Reopen project</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>
    </SurfaceSection>
  );
};
