import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Archive, CheckCircle2, CircleAlert, CircleCheck, Lock, RotateCcw, Undo2 } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type DecideHandover,
  type NewHandover,
  type ProjectHandover,
  type ReopenProject,
} from '../../../../api/clients/work/delivery';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { formatDate, isValidDate } from '../../deliveryWork/dates';
import type { ServerDeliveryProps } from '../contract';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { readable, useLiveRefresh } from '../liveRefresh';
import { collectWorkPages } from '../pages';
import { countOf, sentenceCase } from '../items/labels';
import {
  healthLabel,
  healthTone,
  useActiveDirectory,
  useDeliveryActor,
  useLatestVersion,
  useLifecycleProject,
  useOperationKey,
  useServerMutation,
} from './logic';
import {
  Badge,
  Empty,
  Field,
  FormError,
  Loading,
  ProgressBar,
  QueryError,
  ReadOnlyNote,
  Section,
  inputClass,
  selectClass,
  textareaClass,
} from './ui';

export function HandoverTab({ project }: Pick<ServerDeliveryProps, 'project' | 'open'>) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const live = useLiveRefresh('page', cache);
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const directory = useActiveDirectory();
  const lifecycle = useLifecycleProject(project, scope);

  const controls = useQuery({
    ...live,
    queryKey: ['work', scope, 'controls', project.id],
    queryFn: ({ signal }) => client.getControls(project.id, signal),
    retry: false,
  }, cache);
  const handovers = useQuery({
    ...live,
    queryKey: ['work', scope, 'handovers', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listHandovers(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);
  const milestones = useQuery({
    ...live,
    queryKey: ['work', scope, 'milestones', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listMilestones(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);
  const risks = useQuery({
    ...live,
    queryKey: ['work', scope, 'risks', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listRisks(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const [recipientId, setRecipientId] = useState('');
  const [summary, setSummary] = useState('');
  const [proof, setProof] = useState('');
  const [riskAcceptanceNote, setRiskAcceptanceNote] = useState('');
  const [reviewOn, setReviewOn] = useState('');
  const [formError, setFormError] = useState('');
  const [returnOpen, setReturnOpen] = useState(false);
  const [returnReason, setReturnReason] = useState('');
  const [returnError, setReturnError] = useState('');
  const [actionError, setActionError] = useState('');
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenError, setReopenError] = useState('');
  const submitKey = useOperationKey();
  const acceptKey = useOperationKey();
  const returnKey = useOperationKey();
  const archiveKey = useOperationKey();
  const restoreKey = useOperationKey();
  const reopenKey = useOperationKey();

  const [acceptedLocally, setAcceptedLocally] = useState(false);
  const pending = readable(handovers)?.find(row => row.status === 'pending') ?? null;
  const history = readable(handovers)?.filter(row => row.status !== 'pending') ?? [];
  const openRisks = readable(risks)?.filter(risk => risk.status === 'open') ?? [];
  const incompleteMilestones = readable(milestones)?.filter(m => m.isRequired && m.status !== 'completed') ?? [];
  const controlsData = readable(controls);
  const total = controlsData?.deliverableTotal ?? 0;
  const done = controlsData?.deliverableDone ?? 0;
  const version = Math.max(
    useLatestVersion(lifecycle.project, controlsData),
    acceptedLocally && lifecycle.project.state === 'active' && project.state === 'active' ? project.version + 1 : 0,
  );
  const inferredState = acceptedLocally && lifecycle.project.state === 'active' && project.state === 'active'
    ? 'closed'
    : lifecycle.project.state;
  const state = inferredState === project.state && controlsData &&
    controlsData.state !== project.state && controlsData.version >= lifecycle.project.version
    ? controlsData.state
    : inferredState;
  const isActive = state === 'active';
  const isAccepted = state === 'closed';
  const isArchived = state === 'archived';

  const privateReaders = new Set([project.leadId, ...project.memberIds]);
  const eligible = directory.active.filter(entry =>
    entry.id !== actor.id && (project.visibility !== 'private' || privateReaders.has(entry.id)));
  useEffect(() => {
    setAcceptedLocally(false);
  }, [scope, project.id]);
  useEffect(() => {
    if (recipientId && eligible.some(entry => entry.id === recipientId)) return;
    setRecipientId(eligible[0]?.id ?? '');
  }, [directory.entries, project.id, project.visibility, project.leadId, project.memberIds, actor.id, recipientId]);

  const submitMutation = useServerMutation(
    (vars: { body: NewHandover; key: string }) => client.submitHandover(project.id, vars.body, vars.key),
    {
      onSuccess() {
        submitKey.clear();
        setSummary('');
        setProof('');
        setRiskAcceptanceNote('');
        setReviewOn('');
        setFormError('');
      },
    },
  );
  const decideMutation = useServerMutation(
    (vars: { id: string; body: DecideHandover; key: string }) =>
      client.decideHandover(vars.id, vars.body, vars.key),
    {
      onSuccess(_data, vars) {
        if (vars.body.decision === 'accept') {
          acceptKey.clear();
          setAcceptedLocally(true);
        } else returnKey.clear();
        setReturnOpen(false);
        setReturnReason('');
        setReturnError('');
        setActionError('');
      },
    },
  );
  const archiveMutation = useServerMutation(
    (vars: { key: string; expectedVersion: number }) =>
      client.archiveProject(project.id, { expectedVersion: vars.expectedVersion }, vars.key),
    {
      onSuccess(data) {
        archiveKey.clear();
        setAcceptedLocally(false);
        lifecycle.apply(data);
        setActionError('');
      },
    },
  );
  const restoreMutation = useServerMutation(
    (vars: { key: string; expectedVersion: number }) =>
      client.restoreProject(project.id, { expectedVersion: vars.expectedVersion }, vars.key),
    {
      onSuccess(data) {
        restoreKey.clear();
        setAcceptedLocally(false);
        lifecycle.apply(data);
        setActionError('');
      },
    },
  );
  const reopenMutation = useServerMutation(
    (vars: { body: ReopenProject; key: string }) => client.reopenProject(project.id, vars.body, vars.key),
    {
      onSuccess(data) {
        reopenKey.clear();
        setAcceptedLocally(false);
        lifecycle.apply(data);
        setReopenOpen(false);
        setReopenReason('');
        setReopenError('');
      },
    },
  );

  function submitHandover(event: FormEvent) {
    event.preventDefault();
    if (submitMutation.mutation.isPending) return;
    if (!recipientId) { setFormError('Choose an active recipient from the directory.'); return; }
    const cleanSummary = summary.trim();
    const cleanProof = proof.trim();
    if (!cleanSummary) { setFormError('Add a package summary.'); return; }
    if (!cleanProof) { setFormError('Add handover proof or evidence.'); return; }
    if (reviewOn && !isValidDate(reviewOn)) { setFormError('Choose a valid review date.'); return; }
    if (risks.isSuccess && openRisks.length > 0 && !riskAcceptanceNote.trim()) {
      setFormError('Open risks require a written acceptance note from the recipient.');
      return;
    }
    const body: NewHandover = {
      recipientId,
      summary: cleanSummary,
      proof: cleanProof,
      riskAcceptanceNote: riskAcceptanceNote.trim() || null,
      reviewOn: reviewOn || null,
    };
    void submitMutation.run({ body, key: submitKey.keyFor(JSON.stringify(body)) });
  }

  function acceptHandover() {
    if (!pending || decideMutation.mutation.isPending) return;
    const body: DecideHandover = { expectedVersion: pending.version, decision: 'accept' };
    void decideMutation.run({ id: pending.id, body, key: acceptKey.keyFor(JSON.stringify(body)) });
  }

  function submitReturn(event: FormEvent) {
    event.preventDefault();
    if (!pending || decideMutation.mutation.isPending) return;
    const reason = returnReason.trim();
    if (!reason) { setReturnError('A reason is required to return a handover.'); return; }
    const body: DecideHandover = { expectedVersion: pending.version, decision: 'return', reason };
    void decideMutation.run({ id: pending.id, body, key: returnKey.keyFor(JSON.stringify(body)) });
  }

  function submitReopen(event: FormEvent) {
    event.preventDefault();
    if (reopenMutation.mutation.isPending) return;
    const reason = reopenReason.trim();
    if (!reason) { setReopenError('A reason is required to reopen the project.'); return; }
    const body: ReopenProject = { expectedVersion: version, reason };
    void reopenMutation.run({ body, key: reopenKey.keyFor(JSON.stringify(body)) });
  }

  const canSubmit = isActive && actor.isManager && !pending;

  return (
    <div className="grid min-w-0 gap-x-6 gap-y-1 px-4 pb-6 md:px-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <Section
          title="Readiness"
          aside={controlsData ? <Badge tone={healthTone(controlsData.health)}>{healthLabel(controlsData.health)}</Badge> : undefined}
        >
          {controls.isPending && <Loading>Loading delivery readiness…</Loading>}
          {controls.isError && <QueryError error={controls.error} retry={() => controls.refetch()} />}
          {controlsData && (
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <ProgressBar done={done} total={total} label={`${done} of ${total} deliverables done`} />
                <span className="text-fg-2">deliverables complete</span>
              </div>
              <ul className="space-y-1.5" aria-label="Handover readiness checks">
                <Check ok={total > 0}>{total > 0 ? `The project has ${countOf(total, 'deliverable')}.` : 'The project needs at least one deliverable.'}</Check>
                <Check ok={total > 0 && done === total}>
                  {total > 0 && done === total ? 'All deliverables are complete.' : `${countOf(total - done, 'deliverable')} still open.`}
                </Check>
                {milestones.isPending && <li className="text-fg-3">Checking required milestones…</li>}
                {milestones.isError && (
                  <Check ok={false}>
                    Required milestones could not be verified. <button type="button" className="underline" onClick={() => milestones.refetch()}>Retry</button>
                  </Check>
                )}
                {milestones.isSuccess && (
                  <Check ok={incompleteMilestones.length === 0}>
                    {incompleteMilestones.length === 0
                      ? 'Required milestones are complete.'
                      : `${countOf(incompleteMilestones.length, 'required milestone')} incomplete.`}
                  </Check>
                )}
                {risks.isPending && <li className="text-fg-3">Checking open risks…</li>}
                {risks.isError && (
                  <Check ok={false}>
                    Open risks could not be verified. <button type="button" className="underline" onClick={() => risks.refetch()}>Retry</button>
                  </Check>
                )}
                {risks.isSuccess && (
                  <Check ok={openRisks.length === 0}>
                    {openRisks.length === 0
                      ? 'No open risks need written acceptance.'
                      : `${countOf(openRisks.length, 'open risk')} to accept in writing in the handover package.`}
                  </Check>
                )}
              </ul>
            </div>
          )}
        </Section>

        {pending && (
          <Section title="Handover awaiting decision">
            <div className="space-y-2 rounded-lg border border-border px-3 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-fg-3" aria-hidden="true" />
                <span className="font-medium text-foreground">Pending review</span>
                              </div>
              <dl className="space-y-1 text-xs text-fg-2">
                <div><dt className="inline text-fg-3">Recipient: </dt><dd className="inline">{directory.nameOf(pending.recipientId)}</dd></div>
                <div><dt className="inline text-fg-3">Submitted by: </dt><dd className="inline">{directory.nameOf(pending.submittedBy)} · {formatDate(pending.createdAt.slice(0, 10))}</dd></div>
                <div><dt className="inline text-fg-3">Summary: </dt><dd className="inline break-words">{pending.summary}</dd></div>
                <div><dt className="inline text-fg-3">Proof: </dt><dd className="inline break-words">{pending.proof}</dd></div>
                {pending.riskAcceptanceNote && <div><dt className="inline text-fg-3">Risk acceptance: </dt><dd className="inline break-words">{pending.riskAcceptanceNote}</dd></div>}
                {pending.reviewOn && <div><dt className="inline text-fg-3">Review date: </dt><dd className="inline">{formatDate(pending.reviewOn)}</dd></div>}
              </dl>
              <FormError>{actionError || (decideMutation.mutation.isError ? formatMutationError(decideMutation.mutation.error) : '')}</FormError>
              {isActive && !actor.isGuest && pending.recipientId === actor.id ? (
                returnOpen ? (
                  <form aria-label="Return handover" onSubmit={submitReturn} noValidate className="space-y-2">
                    <FormError>{returnError}</FormError>
                    <Field label="Return reason" htmlFor="handover-return-reason">
                      <textarea id="handover-return-reason" className={textareaClass} value={returnReason} maxLength={500}
                        onChange={event => setReturnReason(event.target.value)} />
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" size="sm" disabled={decideMutation.mutation.isPending}>
                        {decideMutation.mutation.isPending ? 'Saving…' : 'Return handover'}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" disabled={decideMutation.mutation.isPending}
                        onClick={() => { returnKey.clear(); setReturnOpen(false); setReturnError(''); }}>Cancel</Button>
                    </div>
                  </form>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={decideMutation.mutation.isPending} onClick={acceptHandover}>
                      {decideMutation.mutation.isPending ? 'Saving…' : 'Accept handover'}
                    </Button>
                    <Button size="sm" variant="outline" disabled={decideMutation.mutation.isPending}
                      onClick={() => { returnKey.clear(); setReturnReason(''); setReturnError(''); setReturnOpen(true); }}>
                      Return handover
                    </Button>
                  </div>
                )
              ) : (
                <ReadOnlyNote>
                  Waiting for {directory.nameOf(pending.recipientId)} to accept or return the handover.
                </ReadOnlyNote>
              )}
            </div>
          </Section>
        )}

        {canSubmit && (
          <Section title="Submit handover">
            <form aria-label="Submit handover" onSubmit={submitHandover} noValidate className="space-y-3">
              <FormError>{formError || (submitMutation.mutation.isError ? formatMutationError(submitMutation.mutation.error) : '')}</FormError>
              <Field label="Recipient" htmlFor="handover-recipient"
                hint="The person who accepts or returns the package.">
                <select id="handover-recipient" className={selectClass} value={recipientId}
                  disabled={directory.isPending || eligible.length === 0}
                  onChange={event => setRecipientId(event.target.value)}>
                  {eligible.length === 0 && <option value="">{directory.isPending ? 'Loading directory…' : 'No eligible recipient'}</option>}
                  {eligible.map(entry => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
                </select>
              </Field>
              {directory.isError && (
                <QueryError label="People directory is unavailable." error={directory.error} retry={() => directory.refetch()} />
              )}
              {!directory.isPending && !directory.isError && directory.enabled && eligible.length === 0 && (
                <p className="text-xs text-fg-3">No active non-guest directory member is eligible to receive this project.</p>
              )}
              {!directory.enabled && (
                <ReadOnlyNote>
                  The People directory is not available in this workspace, so no handover recipient can be selected.
                </ReadOnlyNote>
              )}
              <Field label="Package summary" htmlFor="handover-summary">
                <textarea id="handover-summary" className={textareaClass} value={summary} maxLength={1000}
                  onChange={event => setSummary(event.target.value)} />
              </Field>
              <Field label="Proof" htmlFor="handover-proof" hint="Link or reference to supporting evidence.">
                <textarea id="handover-proof" className={textareaClass} value={proof} maxLength={2000}
                  onChange={event => setProof(event.target.value)} />
              </Field>
              <Field label="Risk acceptance note" htmlFor="handover-risk-note"
                hint={openRisks.length > 0
                  ? 'Required: the recipient accepts the remaining open risks in writing.'
                  : 'Optional when no open risks remain.'}>
                <textarea id="handover-risk-note" className={textareaClass} value={riskAcceptanceNote} maxLength={1000}
                  onChange={event => setRiskAcceptanceNote(event.target.value)} />
              </Field>
              <Field label="Review date" htmlFor="handover-review">
                <input id="handover-review" type="date" className={inputClass} value={reviewOn}
                  onChange={event => setReviewOn(event.target.value)} />
              </Field>
              <Button type="submit" size="sm" disabled={submitMutation.mutation.isPending || !recipientId || directory.isPending}>
                {submitMutation.mutation.isPending ? 'Submitting…' : 'Submit handover'}
              </Button>
            </form>
          </Section>
        )}

        {isActive && !pending && !actor.isManager && (
          <div className="py-3">
            <ReadOnlyNote>Only the project lead or an authorized manager can submit the handover package.</ReadOnlyNote>
          </div>
        )}
        {isAccepted && (
          <Section title="Accepted">
            <div className="space-y-2 rounded-lg border border-border px-3 py-3 text-sm">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-fg-3" aria-hidden="true" />
                <span className="font-medium text-foreground">Project accepted</span>
              </div>
              <p className="text-fg-2">
                Delivery is locked and read-only. The project may be archived, or reopened with a reason, by the lead.
              </p>
            </div>
          </Section>
        )}
        {isArchived && (
          <Section title="Archived">
            <div className="space-y-2 rounded-lg border border-border px-3 py-3 text-sm">
              <p className="font-medium text-foreground">Archived</p>
              <p className="text-fg-2">
                Delivery is read-only and hidden from active lists. Restoring returns the project to Accepted; reopening is a separate step with a reason.
              </p>
            </div>
          </Section>
        )}
      </div>

      <aside className="min-w-0 space-y-1">
        <Section title="Handover history">
          {handovers.isPending && <Loading>Loading handovers…</Loading>}
          {handovers.isError && <QueryError error={handovers.error} retry={() => handovers.refetch()} />}
          {handovers.isSuccess && history.length === 0 && <Empty>No decided handovers yet.</Empty>}
          {history.length > 0 && (
            <ul className="space-y-2">
              {history.map(row => (
                <HandoverHistoryRow key={row.id} row={row} nameOf={directory.nameOf} />
              ))}
            </ul>
          )}
        </Section>

        {(!isActive || !actor.isManager) && <Section title="Project lifecycle">
          <FormError>
            {archiveMutation.mutation.isError
              ? formatMutationError(archiveMutation.mutation.error)
              : restoreMutation.mutation.isError
                ? formatMutationError(restoreMutation.mutation.error)
                : ''}
          </FormError>
          {isAccepted && actor.isManager && (
            <Button size="sm" variant="outline" disabled={archiveMutation.mutation.isPending}
              onClick={() => {
                if (archiveMutation.mutation.isPending) return;
                const body = { expectedVersion: version };
                void archiveMutation.run({ key: archiveKey.keyFor(JSON.stringify(body)), expectedVersion: version });
              }}>
              <Archive className="h-3.5 w-3.5" aria-hidden="true" />
              {archiveMutation.mutation.isPending ? 'Archiving…' : 'Archive project'}
            </Button>
          )}
          {isAccepted && actor.canReopen && (
            reopenOpen ? (
              <form aria-label="Reopen project" onSubmit={submitReopen} noValidate className="space-y-3">
                <FormError>{reopenError || (reopenMutation.mutation.isError ? formatMutationError(reopenMutation.mutation.error) : '')}</FormError>
                <Field label="Reason" htmlFor="reopen-reason" hint="Recorded with the actor and time. Milestones and versions are kept.">
                  <textarea id="reopen-reason" className={textareaClass} value={reopenReason} maxLength={500}
                    onChange={event => setReopenReason(event.target.value)} />
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" disabled={reopenMutation.mutation.isPending}>
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    {reopenMutation.mutation.isPending ? 'Reopening…' : 'Reopen project'}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={reopenMutation.mutation.isPending}
                    onClick={() => { reopenKey.clear(); setReopenOpen(false); setReopenError(''); }}>Cancel</Button>
                </div>
              </form>
            ) : (
              <Button size="sm" variant="outline" onClick={() => { reopenKey.clear(); setReopenReason(''); setReopenError(''); setReopenOpen(true); }}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />Reopen project
              </Button>
            )
          )}
          {isAccepted && !actor.canReopen && (
            <ReadOnlyNote>Only the project lead or an organization admin can reopen an accepted project.</ReadOnlyNote>
          )}
          {isArchived && actor.isManager && (
            <Button size="sm" variant="outline" disabled={restoreMutation.mutation.isPending}
              onClick={() => {
                if (restoreMutation.mutation.isPending) return;
                const body = { expectedVersion: version };
                void restoreMutation.run({ key: restoreKey.keyFor(JSON.stringify(body)), expectedVersion: version });
              }}>
              <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
              {restoreMutation.mutation.isPending ? 'Restoring…' : 'Restore project'}
            </Button>
          )}
          {((isActive || isAccepted) && !actor.isManager) || (isArchived && !actor.isManager) ? (
            <ReadOnlyNote>Only the project lead or an authorized manager can close, archive or restore this project.</ReadOnlyNote>
          ) : null}
        </Section>}
      </aside>
    </div>
  );
}

function Check({ ok, children }: { ok: boolean; children: ReactNode }) {
  const Icon = ok ? CircleCheck : CircleAlert;
  return (
    <li className="flex items-start gap-2 text-fg-2">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`} aria-hidden="true" />
      <span className="min-w-0"><span className="sr-only">{ok ? 'Ready: ' : 'Not ready: '}</span>{children}</span>
    </li>
  );
}

function HandoverHistoryRow({ row, nameOf }: { row: ProjectHandover; nameOf: (id?: string | null) => string }) {
  return (
    <li className="space-y-1 rounded-md border border-border px-3 py-2 text-xs text-fg-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={row.status === 'accepted' ? 'green' : row.status === 'returned' ? 'orange' : 'gray'}>{sentenceCase(row.status)}</Badge>
        <span className="tabular-nums text-fg-3">{formatDate(row.createdAt.slice(0, 10))}</span>
      </div>
      <p className="break-words"><span className="text-fg-3">Recipient: </span>{nameOf(row.recipientId)}</p>
      <p className="break-words">{row.summary}</p>
      {row.decisionNote && <p className="break-words"><span className="text-fg-3">Decision note: </span>{row.decisionNote}</p>}
      {row.decidedBy && (
        <p className="break-words text-fg-3">
          {row.status === 'accepted' ? 'Accepted' : 'Returned'} by {nameOf(row.decidedBy)}
          {row.decidedAt ? ` · ${formatDate(row.decidedAt.slice(0, 10))}` : ''}
        </p>
      )}
    </li>
  );
}
