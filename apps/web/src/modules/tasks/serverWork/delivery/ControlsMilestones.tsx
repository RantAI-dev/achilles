import { useVersionAtOpen } from '../heldVersion';
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type NewMilestone,
  type PatchMilestone,
  type ProjectMilestone,
} from '../../../../api/clients/work/delivery';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { formatDate, isValidDate } from '../../deliveryWork/dates';
import type { ServerDestination } from '../contract';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { useLiveRefresh } from '../liveRefresh';
import { collectWorkPages } from '../pages';
import { sentenceCase } from '../items/labels';
import {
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

interface Props {
  project: WorkProject;
  open: (destination: ServerDestination) => void;
}

type Mode = { kind: 'new' } | { kind: 'edit'; milestone: ProjectMilestone };

function statusTone(status: string): 'green' | 'orange' | 'gray' {
  if (status === 'completed') return 'green';
  if (status === 'missed') return 'orange';
  return 'gray';
}

export function ControlsMilestones({ project }: Props) {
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
  const [targetOn, setTargetOn] = useState(project.targetOn ?? '');
  const [isRequired, setIsRequired] = useState(true);
  const [status, setStatus] = useState('planned');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState('');
  const opKey = useOperationKey();

  const query = useQuery({
    ...live,
    queryKey: ['work', scope, 'milestones', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listMilestones(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const editing = mode?.kind === 'edit' ? mode.milestone : null;
  const editRow = query.data?.find(row => row.id === editing?.id) ?? editing;
  const [editVersion, retakeEdit] = useVersionAtOpen(!!editing, editRow?.version ?? 0, editing?.id);

  const { mutation, run } = useServerMutation(
    async (vars:
      | { kind: 'create'; body: NewMilestone; key: string }
      | { kind: 'edit'; id: string; body: PatchMilestone }) => vars.kind === 'create'
      ? client.createMilestone(project.id, vars.body, vars.key)
      : client.updateMilestone(project.id, vars.id, vars.body),
    {
      onConflict() {
        retakeEdit();
      },
      onSuccess() {
        opKey.clear();
        setMode(null);
        setFormError('');
      },
    },
  );

  function startNew() {
    opKey.clear();
    setTitle('');
    setOwnerId(project.leadId);
    setTargetOn(project.targetOn ?? '');
    setIsRequired(true);
    setStatus('planned');
    setNotes('');
    setFormError('');
    setMode({ kind: 'new' });
  }

  function startEdit(milestone: ProjectMilestone) {
    opKey.clear();
    setTitle(milestone.title);
    setOwnerId(milestone.ownerId);
    setTargetOn(milestone.targetOn);
    setIsRequired(milestone.isRequired);
    setStatus(milestone.status);
    setNotes(milestone.notes);
    setFormError('');
    setMode({ kind: 'edit', milestone });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!mode || mutation.isPending) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) { setFormError('Milestone title is required.'); return; }
    if (!isValidDate(targetOn)) { setFormError('Choose a valid target date.'); return; }
    if (!ownerId) { setFormError('Choose a milestone owner.'); return; }
    if (mode.kind === 'new') {
      const body: NewMilestone = {
        title: cleanTitle,
        ownerId,
        targetOn,
        isRequired,
        notes: notes.trim(),
      };
      void run({ kind: 'create', body, key: opKey.keyFor(JSON.stringify(body)) });
    } else {
      const body: PatchMilestone = {
        expectedVersion: editVersion,
        title: cleanTitle,
        ownerId,
        targetOn,
        isRequired,
        status,
        notes: notes.trim(),
      };
      void run({ kind: 'edit', id: mode.milestone.id, body });
    }
  }

  const owners = new Map<string, string>();
  if (project.leadId) owners.set(project.leadId, directory.nameOf(project.leadId));
  for (const entry of directory.active) owners.set(entry.id, entry.displayName);
  if (ownerId && !owners.has(ownerId)) owners.set(ownerId, directory.nameOf(ownerId));

  return (
    <Section
      title="Milestones"
      aside={editable && !mode ? (
        <Button size="sm" variant="outline" onClick={startNew}><Plus className="h-3.5 w-3.5" aria-hidden="true" />New milestone</Button>
      ) : undefined}
    >
      {mode && (
        <form aria-label={mode.kind === 'new' ? 'New milestone' : 'Edit milestone'}
          onSubmit={submit} noValidate className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">
            {mode.kind === 'new' ? 'New milestone' : `Edit ${mode.milestone.title}`}
          </h3>
          <FormError>{formError || (mutation.isError ? formatMutationError(mutation.error) : '')}</FormError>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Title" htmlFor="milestone-title">
              <input id="milestone-title" className={inputClass} value={title} maxLength={160}
                onChange={event => setTitle(event.target.value)} />
            </Field>
            <Field label="Owner" htmlFor="milestone-owner">
              <select id="milestone-owner" className={selectClass} value={ownerId}
                onChange={event => setOwnerId(event.target.value)}>
                {[...owners].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="Target date" htmlFor="milestone-target">
              <input id="milestone-target" type="date" className={inputClass} value={targetOn}
                onChange={event => setTargetOn(event.target.value)} />
            </Field>
            {mode.kind === 'edit' && (
              <Field label="Status" htmlFor="milestone-status">
                <select id="milestone-status" className={selectClass} value={status}
                  onChange={event => setStatus(event.target.value)}>
                  <option value="planned">Planned</option>
                  <option value="completed">Completed</option>
                  <option value="missed">Missed</option>
                </select>
              </Field>
            )}
          </div>
          <Field label="Notes" htmlFor="milestone-notes">
            <textarea id="milestone-notes" className={textareaClass} value={notes} maxLength={2000}
              onChange={event => setNotes(event.target.value)} />
          </Field>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" checked={isRequired} onChange={event => setIsRequired(event.target.checked)} />
            Required for handover
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={mutation.isPending}>
              {mutation.isPending ? 'Saving…' : mode.kind === 'new' ? 'Save milestone' : 'Save changes'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={mutation.isPending}
              onClick={() => { opKey.clear(); setMode(null); setFormError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      {query.isPending && <Loading>Loading milestones…</Loading>}
      {query.isError && <QueryError error={query.error} retry={() => query.refetch()} />}
      {query.isSuccess && query.data.length === 0 && (
        <Empty>{editable ? 'No milestones yet. Add one to track required delivery gates.' : 'No milestones recorded.'}</Empty>
      )}
      {query.isSuccess && query.data.length > 0 && (
        <ul className="divide-y divide-border border-t border-border">
          {query.data.map(milestone => (
            <li key={milestone.id} className="flex min-w-0 flex-wrap items-start gap-2 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words text-sm font-medium text-foreground">{milestone.title}</span>
                  <Badge tone={statusTone(milestone.status)}>{sentenceCase(milestone.status)}</Badge>
                  {milestone.isRequired && <Badge tone="blue">Required</Badge>}
                </div>
                <p className="break-words text-xs text-fg-3">
                  Owner {directory.nameOf(milestone.ownerId)} · Target {formatDate(milestone.targetOn)} · Baseline {formatDate(milestone.baselineTargetOn)}
                </p>
                {milestone.notes && <p className="break-words text-sm text-fg-2">{milestone.notes}</p>}
              </div>
              {editable && (
                <Button size="sm" variant="ghost" aria-label={`Edit milestone ${milestone.title}`}
                  disabled={mutation.isPending} onClick={() => startEdit(milestone)}>
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!editable && (
        <ReadOnlyNote>
          {project.state === 'archived'
            ? 'Archived projects are read-only.'
            : project.state === 'closed'
              ? 'Accepted projects keep milestones read-only until reopened.'
              : 'Only the project lead can add or edit milestones.'}
        </ReadOnlyNote>
      )}
    </Section>
  );
}
