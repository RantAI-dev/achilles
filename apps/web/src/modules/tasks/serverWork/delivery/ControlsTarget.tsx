import { useVersionAtOpen } from '../heldVersion';
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type NewTargetChange,
  type ProjectControls,
} from '../../../../api/clients/work/delivery';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { formatDate, formatDateLong, isValidDate } from '../../deliveryWork/dates';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import {
  useActiveDirectory,
  useDeliveryActor,
  useLatestVersion,
  useOperationKey,
  useServerMutation,
} from './logic';
import {
  Field,
  FormError,
  Loading,
  QueryError,
  ReadOnlyNote,
  Section,
  inputClass,
  textareaClass,
} from './ui';

export function ControlsTarget({
  project,
  controls,
  open,
}: {
  project: WorkProject;
  controls?: ProjectControls;
  open: (destination: { kind: 'project'; id: string; tab?: string }) => void;
}) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const directory = useActiveDirectory();
  const editable = actor.isManager && project.state === 'active';
  const version = useLatestVersion(project, controls);
  const [openForm, setOpenForm] = useState(false);
  const [openedVersion, retakeVersion] = useVersionAtOpen(openForm, version);
  const [newTargetOn, setNewTargetOn] = useState(project.targetOn ?? '');
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState('');
  const opKey = useOperationKey();

  const changes = useQuery({
    queryKey: ['work', scope, 'targetChanges', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listTargetChanges(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const { mutation, run } = useServerMutation(
    (vars: { body: NewTargetChange; key: string }) =>
      client.recordTargetChange(project.id, vars.body, vars.key),
    {
      onConflict() {
        retakeVersion();
      },
      onSuccess() {
        opKey.clear();
        setOpenForm(false);
        setReason('');
        setFormError('');
      },
    },
  );

  function start() {
    opKey.clear();
    setNewTargetOn(controls?.targetOn ?? project.targetOn ?? '');
    setReason('');
    setFormError('');
    setOpenForm(true);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (mutation.isPending) return;
    if (!isValidDate(newTargetOn)) { setFormError('Choose a valid new target date.'); return; }
    const trimmed = reason.trim();
    if (!trimmed) { setFormError('A reason is required for a target change.'); return; }
    const body: NewTargetChange = {
      expectedVersion: openedVersion,
      newTargetOn,
      reason: trimmed,
    };
    void run({ body, key: opKey.keyFor(JSON.stringify(body)) });
  }

  const baseline = controls?.baselineTargetOn ?? project.baselineTargetOn ?? null;
  const currentTarget = controls?.targetOn ?? project.targetOn ?? null;

  return (
    <Section
      title="Target and baseline"
      aside={editable && !openForm ? (
        <Button size="sm" variant="outline" onClick={start}>Change target</Button>
      ) : undefined}
    >
      <dl className="grid gap-2 text-[13px] sm:grid-cols-2">
        <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <dt className="text-fg-3">Original baseline</dt>
          <dd className="whitespace-nowrap tabular-nums text-foreground">{baseline ? formatDate(baseline) : 'Not set'}</dd>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <dt className="text-fg-3">Current target</dt>
          <dd className="whitespace-nowrap tabular-nums font-medium text-foreground">{currentTarget ? formatDate(currentTarget) : 'Not set'}</dd>
        </div>
      </dl>
      <p className="text-xs text-fg-3">
        Each change is recorded with its reason. Work, milestone and publish dates do not move with it.
      </p>

      {openForm && (
        <form aria-label="Change target" onSubmit={submit} noValidate className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">Change target</h3>
          <FormError>{formError || (mutation.isError ? formatMutationError(mutation.error) : '')}</FormError>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="New target" htmlFor="target-new" hint={isValidDate(newTargetOn) ? formatDateLong(newTargetOn) : undefined}>
              <input id="target-new" type="date" className={inputClass} value={newTargetOn}
                onChange={event => setNewTargetOn(event.target.value)} />
            </Field>
            <Field label="Reason" htmlFor="target-reason" className="sm:col-span-2"
              hint="Recorded with the previous target, new target, actor and time.">
              <textarea id="target-reason" className={textareaClass} value={reason} maxLength={500}
                onChange={event => setReason(event.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={mutation.isPending}>
              {mutation.isPending ? 'Saving…' : 'Save target change'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={mutation.isPending}
              onClick={() => { opKey.clear(); setOpenForm(false); setFormError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <h3 className="inline-flex items-center gap-1.5 text-xs font-medium text-fg-2">
          <History className="h-3.5 w-3.5" aria-hidden="true" />Target change history
        </h3>
        <button type="button" className="text-xs underline" onClick={() => open({ kind: 'project', id: project.id, tab: 'work' })}>
          View project work
        </button>
      </div>
      {changes.isPending && <Loading>Loading target changes…</Loading>}
      {changes.isError && <QueryError error={changes.error} retry={() => changes.refetch()} />}
      {changes.isSuccess && changes.data.length === 0 && (
        <p className="text-xs text-fg-3">The original target is still the delivery baseline.</p>
      )}
      {changes.isSuccess && changes.data.length > 0 && (
        <ul className="space-y-2">
          {changes.data.map(change => (
            <li key={change.id} className="rounded-md border border-border px-3 py-2">
              <p className="text-sm font-medium tabular-nums text-foreground">
                {change.previousTargetOn ? formatDate(change.previousTargetOn) : 'Unset'} → {formatDate(change.newTargetOn)}
              </p>
              <p className="break-words text-xs text-fg-2">{change.reason}</p>
              <p className="mt-1 break-words text-xs text-fg-3">
                {directory.nameOf(change.actorId)} · {formatDate(change.createdAt.slice(0, 10))} · Baseline {formatDate(change.baselineTargetOn)} ·
                {' '}{change.impactedTaskCount} item{change.impactedTaskCount === 1 ? '' : 's'} and {change.impactedMilestoneCount} milestone{change.impactedMilestoneCount === 1 ? '' : 's'} after target
              </p>
            </li>
          ))}
        </ul>
      )}
      {!editable && (
        <ReadOnlyNote>
          {project.state === 'archived'
            ? 'Archived projects keep the target baseline and change log read-only.'
            : project.state === 'closed'
              ? 'Accepted projects keep the target baseline and change log read-only until reopened.'
              : 'Only the project lead can change the delivery target.'}
        </ReadOnlyNote>
      )}
    </Section>
  );
}
