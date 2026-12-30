import { useVersionAtOpen } from '../heldVersion';
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type NewRisk,
  type PatchRisk,
  type ProjectRisk,
} from '../../../../api/clients/work/delivery';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { formatDate, isValidDate } from '../../deliveryWork/dates';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { useLiveRefresh } from '../liveRefresh';
import { collectWorkPages } from '../pages';
import { sentenceCase } from '../items/labels';
import {
  severityTone,
  useActiveDirectory,
  useDeliveryActor,
  useOperationKey,
  useServerMutation,
} from './logic';
import {
  Badge,
  Empty,
  Field,
  FormError,
  Loading,
  QueryError,
  ReadOnlyNote,
  Section,
  inputClass,
  selectClass,
  textareaClass,
} from './ui';

type Mode = { kind: 'new' } | { kind: 'edit'; risk: ProjectRisk };
type Decision = { risk: ProjectRisk; status: 'resolved' | 'accepted' };

function statusTone(status: string): 'green' | 'blue' | 'orange' | 'gray' {
  if (status === 'resolved') return 'green';
  if (status === 'accepted') return 'blue';
  if (status === 'mitigated') return 'orange';
  return 'gray';
}

export function ControlsRisks({ project }: { project: WorkProject }) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const live = useLiveRefresh('page', cache);
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const directory = useActiveDirectory();
  const editable = actor.isManager && project.state === 'active';
  const [mode, setMode] = useState<Mode | null>(null);
  const [title, setTitle] = useState('');
  const [ownerId, setOwnerId] = useState(project.leadId);
  const [severity, setSeverity] = useState('medium');
  const [mitigation, setMitigation] = useState('');
  const [targetOn, setTargetOn] = useState('');
  const [status, setStatus] = useState('open');
  const [resolutionNote, setResolutionNote] = useState('');
  const [formError, setFormError] = useState('');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionError, setDecisionError] = useState('');
  const opKey = useOperationKey();

  const query = useQuery({
    ...live,
    queryKey: ['work', scope, 'risks', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listRisks(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const editing = mode?.kind === 'edit' ? mode.risk : null;
  const editRow = query.data?.find(row => row.id === editing?.id) ?? editing;
  const [editVersion, retakeEdit] = useVersionAtOpen(!!editing, editRow?.version ?? 0, editing?.id);
  const decisionRow = query.data?.find(row => row.id === decision?.risk.id) ?? decision?.risk;
  const [decisionVersion, retakeDecision] = useVersionAtOpen(!!decision, decisionRow?.version ?? 0, decision?.risk.id);

  const saveMutation = useServerMutation(
    async (vars:
      | { kind: 'new'; body: NewRisk; key: string }
      | { kind: 'edit'; id: string; body: PatchRisk }
      | { kind: 'decide'; id: string; body: PatchRisk }) => {
      if (vars.kind === 'new') return client.createRisk(project.id, vars.body, vars.key);
      return client.updateRisk(project.id, vars.id, vars.body);
    },
    {
      onConflict(refresh) {
        retakeEdit(refresh);
        retakeDecision(refresh);
      },
      onSuccess(_data, vars) {
        opKey.clear();
        setFormError('');
        setDecisionError('');
        if (vars.kind === 'decide') {
          setDecision(null);
          setDecisionNote('');
        } else {
          setMode(null);
        }
      },
    },
  );

  function resetFields(risk?: ProjectRisk) {
    opKey.clear();
    setTitle(risk?.title ?? '');
    setOwnerId(risk?.ownerId ?? project.leadId);
    setSeverity(risk?.severity ?? 'medium');
    setMitigation(risk?.mitigation ?? '');
    setTargetOn(risk?.targetOn ?? '');
    setStatus(risk?.status ?? 'open');
    setResolutionNote(risk?.resolutionNote ?? '');
    setFormError('');
  }

  function startNew() {
    resetFields();
    setMode({ kind: 'new' });
  }

  function startEdit(risk: ProjectRisk) {
    resetFields(risk);
    setMode({ kind: 'edit', risk });
  }

  function startDecision(risk: ProjectRisk, next: 'resolved' | 'accepted') {
    opKey.clear();
    setDecision({ risk, status: next });
    setDecisionNote('');
    setDecisionError('');
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!mode || saveMutation.mutation.isPending) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) { setFormError('Risk title is required.'); return; }
    if (!ownerId) { setFormError('Choose a risk owner.'); return; }
    if (targetOn && !isValidDate(targetOn)) { setFormError('Choose a valid review date.'); return; }
    if (mode.kind === 'new') {
      const body: NewRisk = {
        title: cleanTitle,
        ownerId,
        severity,
        mitigation: mitigation.trim(),
        targetOn: targetOn || null,
      };
      void saveMutation.run({ kind: 'new', body, key: opKey.keyFor(JSON.stringify(body)) });
      return;
    }
    if ((status === 'resolved' || status === 'accepted') && !resolutionNote.trim()) {
      setFormError('A resolution note is required for resolved or accepted risks.');
      return;
    }
    const body: PatchRisk = {
      expectedVersion: editVersion,
      title: cleanTitle,
      ownerId,
      severity,
      mitigation: mitigation.trim(),
      status,
      resolutionNote: resolutionNote.trim() || null,
      ...(targetOn ? { targetOn } : {}),
    };
    void saveMutation.run({ kind: 'edit', id: mode.risk.id, body });
  }

  function submitDecision(event: FormEvent) {
    event.preventDefault();
    if (!decision || saveMutation.mutation.isPending) return;
    const note = decisionNote.trim();
    if (!note) { setDecisionError('A resolution note is required.'); return; }
    const body: PatchRisk = {
      expectedVersion: decisionVersion,
      status: decision.status,
      resolutionNote: note,
    };
    void saveMutation.run({ kind: 'decide', id: decision.risk.id, body });
  }

  function reopen(risk: ProjectRisk) {
    if (saveMutation.mutation.isPending) return;
    const current = query.data?.find(row => row.id === risk.id) ?? risk;
    const body: PatchRisk = { expectedVersion: current.version, status: 'open' };
    void saveMutation.run({ kind: 'decide', id: risk.id, body });
  }

  function canUpdate(risk: ProjectRisk) {
    return project.state === 'active' && !actor.isGuest && (actor.isManager || risk.ownerId === actor.id);
  }

  const owners = new Map<string, string>();
  if (project.leadId) owners.set(project.leadId, directory.nameOf(project.leadId));
  for (const entry of directory.active) owners.set(entry.id, entry.displayName);
  if (ownerId && !owners.has(ownerId)) owners.set(ownerId, directory.nameOf(ownerId));

  return (
    <Section
      title="Risk register"
      aside={editable && !mode ? (
        <Button size="sm" variant="outline" onClick={startNew}>Log risk</Button>
      ) : undefined}
    >
      {!mode && !decision && (
        <FormError>{saveMutation.mutation.isError ? formatMutationError(saveMutation.mutation.error) : ''}</FormError>
      )}

      {mode && (
        <form aria-label={mode.kind === 'new' ? 'New risk' : 'Edit risk'} onSubmit={submit} noValidate
          className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">
            {mode.kind === 'new' ? 'New risk' : `Edit ${mode.risk.title}`}
          </h3>
          <FormError>{formError || (saveMutation.mutation.isError ? formatMutationError(saveMutation.mutation.error) : '')}</FormError>
          <Field label="Risk" htmlFor="risk-title">
            <input id="risk-title" className={inputClass} value={title} maxLength={160}
              onChange={event => setTitle(event.target.value)} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Severity" htmlFor="risk-severity">
              <select id="risk-severity" className={selectClass} value={severity}
                onChange={event => setSeverity(event.target.value)}>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </Field>
            <Field label="Owner" htmlFor="risk-owner">
              <select id="risk-owner" className={selectClass} value={ownerId}
                onChange={event => setOwnerId(event.target.value)}>
                {[...owners].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="Review date" htmlFor="risk-target">
              <input id="risk-target" type="date" className={inputClass} value={targetOn}
                onChange={event => setTargetOn(event.target.value)} />
            </Field>
            {mode.kind === 'edit' && (
              <Field label="Status" htmlFor="risk-status">
                <select id="risk-status" className={selectClass} value={status}
                  onChange={event => setStatus(event.target.value)}>
                  <option value="open">Open</option>
                  <option value="mitigated">Mitigated</option>
                  <option value="accepted">Accepted</option>
                  <option value="resolved">Resolved</option>
                </select>
              </Field>
            )}
          </div>
          <Field label="Mitigation" htmlFor="risk-mitigation">
            <textarea id="risk-mitigation" className={textareaClass} value={mitigation} maxLength={2000}
              onChange={event => setMitigation(event.target.value)} />
          </Field>
          {mode.kind === 'edit' && (
            <Field label="Resolution note" htmlFor="risk-resolution-note"
              hint="Required when the risk is resolved or accepted.">
              <textarea id="risk-resolution-note" className={textareaClass} value={resolutionNote} maxLength={2000}
                onChange={event => setResolutionNote(event.target.value)} />
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={saveMutation.mutation.isPending}>
              {saveMutation.mutation.isPending ? 'Saving…' : mode.kind === 'new' ? 'Save risk' : 'Save changes'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
              onClick={() => { opKey.clear(); setMode(null); setFormError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      {decision && (
        <form aria-label={decision.status === 'accepted' ? 'Accept risk' : 'Resolve risk'} onSubmit={submitDecision}
          noValidate className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">
            {decision.status === 'accepted' ? 'Accept risk' : 'Resolve risk'}: {decision.risk.title}
          </h3>
          <FormError>{decisionError || (saveMutation.mutation.isError ? formatMutationError(saveMutation.mutation.error) : '')}</FormError>
          <Field label="Resolution note" htmlFor="risk-decision-note" hint="Recorded with the actor and time.">
            <textarea id="risk-decision-note" className={textareaClass} value={decisionNote} maxLength={2000}
              onChange={event => setDecisionNote(event.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={saveMutation.mutation.isPending}>
              {saveMutation.mutation.isPending ? 'Saving…' : decision.status === 'accepted' ? 'Accept risk' : 'Resolve risk'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
              onClick={() => { opKey.clear(); setDecision(null); setDecisionError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      {query.isPending && <Loading>Loading risks…</Loading>}
      {query.isError && <QueryError error={query.error} retry={() => query.refetch()} />}
      {query.isSuccess && query.data.length === 0 && (
        <Empty>{editable ? 'No risks recorded. Log a risk to track mitigation and acceptance.' : 'No risks recorded.'}</Empty>
      )}
      {query.isSuccess && query.data.length > 0 && (
        <ul className="space-y-2">
          {query.data.map(risk => (
            <li key={risk.id} className="min-w-0 space-y-2 rounded-lg border border-border px-3 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{risk.title}</span>
                <Badge tone={severityTone(risk.severity)}>{sentenceCase(risk.severity)}</Badge>
                <Badge tone={statusTone(risk.status)}>{sentenceCase(risk.status)}</Badge>
              </div>
              {risk.mitigation && <p className="break-words text-sm text-fg-2">{risk.mitigation}</p>}
              <p className="break-words text-xs text-fg-3">
                Owner {directory.nameOf(risk.ownerId)}
                {risk.targetOn ? ` · Review ${formatDate(risk.targetOn)}` : ''}
              </p>
              {(risk.resolutionNote || risk.resolvedBy || risk.resolvedAt) && (
                <p className="break-words rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-fg-2">
                  {risk.status === 'accepted' ? 'Accepted' : 'Resolution'}: {risk.resolutionNote || 'No note'}
                  {risk.resolvedBy ? ` · ${directory.nameOf(risk.resolvedBy)}` : ''}
                  {risk.resolvedAt ? ` · ${formatDate(risk.resolvedAt.slice(0, 10))}` : ''}
                </p>
              )}
              {canUpdate(risk) && !mode && !decision && (
                <div className="flex flex-wrap gap-2">
                  {project.state === 'active' && actor.isManager && (
                    <Button size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
                      onClick={() => startEdit(risk)}>Edit</Button>
                  )}
                  {risk.status === 'open' || risk.status === 'mitigated' ? (
                    <>
                      <Button size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
                        onClick={() => startDecision(risk, 'resolved')}>Resolve risk</Button>
                      <Button size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
                        onClick={() => startDecision(risk, 'accepted')}>Accept risk</Button>
                    </>
                  ) : (
                    <Button size="sm" variant="ghost" disabled={saveMutation.mutation.isPending}
                      onClick={() => reopen(risk)}>Reopen risk</Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {!editable && (
        <ReadOnlyNote>
          {project.state === 'archived'
            ? 'Archived projects keep the risk register read-only.'
            : project.state === 'closed'
              ? 'Accepted projects keep the risk register read-only until reopened.'
              : 'Only the project lead can log risks. Risk owners can resolve or accept their own risks.'}
        </ReadOnlyNote>
      )}
    </Section>
  );
}
