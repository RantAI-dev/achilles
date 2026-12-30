import { useVersionAtOpen } from '../heldVersion';
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, CircleCheck, Play } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type NewSprint,
  type ReplaceSprintItems,
  type WorkSprint,
  type WorkSprintDetail,
} from '../../../../api/clients/work/delivery';
import { createWorkItemsClient, type WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError } from '../../../../api/errors';
import { addDays } from '../../../../lib/schedule';
import { Button } from '../../../../components/ui/button';
import { formatDate, isValidDate } from '../../deliveryWork/dates';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { readable, useLiveRefresh } from '../liveRefresh';
import { collectWorkPages } from '../pages';
import { sentenceCase, statusLabel, todayIsoLocal } from '../items/labels';
import {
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
} from './ui';

function sprintTone(status: string): 'blue' | 'green' | 'gray' {
  if (status === 'active') return 'blue';
  if (status === 'finished') return 'green';
  return 'gray';
}

function itemLabel(id: string, byId: Map<string, WorkItemSummary>): string {
  const item = byId.get(id);
  return item ? `${item.key} ${item.title}` : id;
}

function MembershipPicker({
  items,
  selected,
  onChange,
  loading,
  error,
  retry,
}: {
  items: WorkItemSummary[];
  selected: string[];
  onChange: (ids: string[]) => void;
  loading: boolean;
  error: unknown;
  retry: () => unknown;
}) {
  if (loading) return <Loading>Loading project work…</Loading>;
  if (error) return <QueryError label="Project work is unavailable." error={error} retry={retry} />;
  if (items.length === 0) return <p className="text-xs text-fg-3">No project work available to add.</p>;
  return (
    <fieldset className="min-w-0 space-y-1.5">
      <legend className="text-xs font-medium text-fg-2">Project work</legend>
      <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-2">
        {items.map(item => {
          const checked = selected.includes(item.id);
          return (
            <label key={item.id} className="flex min-w-0 items-center gap-2 rounded px-1 py-1 text-sm text-foreground hover:bg-muted/50">
              <input type="checkbox" checked={checked}
                onChange={() => onChange(checked ? selected.filter(id => id !== item.id) : [...selected, item.id])} />
              <span className="truncate text-xs tabular-nums text-fg-3">{item.key}</span>
              <span className="min-w-0 flex-1 break-words">{item.title}</span>
              <span className="shrink-0 text-xs text-fg-3">{statusLabel(item.typeKey, item.category)}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function SprintsTab({ project }: { project: WorkProject }) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const live = useLiveRefresh('page', cache);
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const itemsClient = createWorkItemsClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const editable = actor.isManager && project.state === 'active';
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [startsOn, setStartsOn] = useState('');
  const [endsOn, setEndsOn] = useState('');
  const [createItems, setCreateItems] = useState<string[]>([]);
  const [createError, setCreateError] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [editItems, setEditItems] = useState<string[]>([]);
  const [editError, setEditError] = useState('');
  const [finishOpen, setFinishOpen] = useState(false);
  const [nextSprintId, setNextSprintId] = useState('');
  const [finishError, setFinishError] = useState('');
  const [actionError, setActionError] = useState('');
  const createKey = useOperationKey();
  const startKey = useOperationKey();
  const finishKey = useOperationKey();

  const sprints = useQuery({
    ...live,
    queryKey: ['work', scope, 'sprints', project.id],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => client.listSprints(project.id, { cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);
  const workItems = useQuery({
    ...live,
    queryKey: ['work', scope, 'project', project.id, 'workItems'],
    queryFn: ({ signal }) => collectWorkPages(
      cursor => itemsClient.listWorkItems({ projectId: project.id, cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const rows = readable(sprints) ?? [];
  useEffect(() => {
    if (!sprints.isSuccess) return;
    if (selectedId && rows.some(row => row.id === selectedId)) return;
    setSelectedId(rows[0]?.id ?? null);
  }, [sprints.isSuccess, sprints.data, selectedId]);

  const selected = rows.find(row => row.id === selectedId) ?? null;
  const [editVersion, retakeEdit] = useVersionAtOpen(editOpen, selected?.version ?? 0, selected?.id);
  const detail = useQuery({
    ...live,
    queryKey: ['work', scope, 'sprint', project.id, selectedId],
    queryFn: ({ signal }) => client.getSprint(selectedId!, signal),
    enabled: Boolean(selectedId),
    retry: false,
  }, cache);

  const itemList = readable(workItems) ?? [];
  const itemById = new Map(itemList.map(item => [item.id, item]));
  const plannedOthers = rows.filter(row => row.status === 'planned' && row.id !== selected?.id);

  // The answer is written after the reread, so it must not go over a newer sprint.
  const keepSprint = (data: WorkSprintDetail) => cache.setQueryData<WorkSprintDetail>(
    ['work', scope, 'sprint', project.id, data.sprint.id],
    old => (old && old.sprint.version > data.sprint.version ? old : data),
  );

  const createMutation = useServerMutation(
    (vars: { body: NewSprint; key: string }) => client.createSprint(project.id, vars.body, vars.key),
    {
      onSuccess() {
        createKey.clear();
        setCreateOpen(false);
        setName('');
        setGoal('');
        setStartsOn('');
        setEndsOn('');
        setCreateItems([]);
        setCreateError('');
      },
    },
  );
  const editMutation = useServerMutation(
    async (vars: { sprintId: string; body: ReplaceSprintItems }): Promise<WorkSprintDetail> =>
      client.replaceSprintItems(vars.sprintId, vars.body),
    {
      onConflict: retakeEdit,
      onSuccess(data) {
        keepSprint(data);
        setEditOpen(false);
        setEditError('');
      },
    },
  );
  const startMutation = useServerMutation(
    (vars: { sprintId: string; expectedVersion: number; key: string }) =>
      client.startSprint(vars.sprintId, { expectedVersion: vars.expectedVersion }, vars.key),
    {
      onSuccess(data) {
        startKey.clear();
        keepSprint(data);
        setActionError('');
      },
    },
  );
  const finishMutation = useServerMutation(
    (vars: { sprintId: string; expectedVersion: number; nextSprintId: string | null; key: string }) =>
      client.finishSprint(vars.sprintId, {
        expectedVersion: vars.expectedVersion,
        nextSprintId: vars.nextSprintId,
      }, vars.key),
    {
      onSuccess(data) {
        finishKey.clear();
        keepSprint(data);
        setFinishOpen(false);
        setNextSprintId('');
        setFinishError('');
        setActionError('');
      },
    },
  );

  function startCreate() {
    createKey.clear();
    setName('');
    setGoal('');
    setStartsOn(todayIsoLocal());
    setEndsOn(addDays(todayIsoLocal(), 13));
    setCreateItems([]);
    setCreateError('');
    setCreateOpen(true);
  }

  function submitCreate(event: FormEvent) {
    event.preventDefault();
    if (createMutation.mutation.isPending) return;
    const cleanName = name.trim();
    if (!cleanName) { setCreateError('Sprint name is required.'); return; }
    if (!isValidDate(startsOn) || !isValidDate(endsOn)) { setCreateError('Choose valid start and end dates.'); return; }
    if (endsOn < startsOn) { setCreateError('End date cannot be before start date.'); return; }
    const body: NewSprint = {
      name: cleanName,
      goal: goal.trim(),
      startsOn,
      endsOn,
      itemIds: createItems,
    };
    void createMutation.run({ body, key: createKey.keyFor(JSON.stringify(body)) });
  }

  function startEdit(sprint: WorkSprint) {
    setEditOpen(true);
    setEditItems([...sprint.itemIds]);
    setEditError('');
    setFinishOpen(false);
  }

  function submitMembership(event: FormEvent, sprint: WorkSprint) {
    event.preventDefault();
    if (editMutation.mutation.isPending) return;
    const body: ReplaceSprintItems = { expectedVersion: editVersion, itemIds: editItems };
    void editMutation.run({ sprintId: sprint.id, body });
  }

  function startSprint(sprint: WorkSprint) {
    if (startMutation.mutation.isPending) return;
    setActionError('');
    const body = { expectedVersion: sprint.version };
    void startMutation.run({
      sprintId: sprint.id,
      expectedVersion: sprint.version,
      key: startKey.keyFor(JSON.stringify(body)),
    });
  }

  function submitFinish(event: FormEvent, sprint: WorkSprint) {
    event.preventDefault();
    if (finishMutation.mutation.isPending) return;
    const body = { expectedVersion: sprint.version, nextSprintId: nextSprintId || null };
    void finishMutation.run({
      sprintId: sprint.id,
      expectedVersion: sprint.version,
      nextSprintId: nextSprintId || null,
      key: finishKey.keyFor(JSON.stringify(body)),
    });
  }

  const currentDetail = readable(detail)?.sprint.id === selectedId ? readable(detail) ?? null : null;

  return (
    <div className="grid min-w-0 gap-x-6 gap-y-1 px-4 pb-6 md:px-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <Section
          title="Sprints"
          aside={editable && !createOpen ? (
            <Button size="sm" variant="outline" onClick={startCreate}>New sprint</Button>
          ) : undefined}
        >
          {createOpen && (
            <form aria-label="New sprint" onSubmit={submitCreate} noValidate className="space-y-3 rounded-lg border border-border p-3">
              <h3 className="text-sm font-medium text-foreground">New sprint</h3>
              <FormError>{createError || (createMutation.mutation.isError ? formatMutationError(createMutation.mutation.error) : '')}</FormError>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Name" htmlFor="sprint-name">
                  <input id="sprint-name" className={inputClass} value={name} maxLength={120}
                    onChange={event => setName(event.target.value)} />
                </Field>
                <Field label="Goal" htmlFor="sprint-goal">
                  <input id="sprint-goal" className={inputClass} value={goal} maxLength={2000}
                    onChange={event => setGoal(event.target.value)} />
                </Field>
                <Field label="Starts on" htmlFor="sprint-start">
                  <input id="sprint-start" type="date" className={inputClass} value={startsOn}
                    onChange={event => setStartsOn(event.target.value)} />
                </Field>
                <Field label="Ends on" htmlFor="sprint-end">
                  <input id="sprint-end" type="date" className={inputClass} value={endsOn}
                    onChange={event => setEndsOn(event.target.value)} />
                </Field>
              </div>
              <MembershipPicker items={itemList} selected={createItems} onChange={setCreateItems}
                loading={workItems.isPending} error={workItems.isError ? workItems.error : null}
                retry={() => workItems.refetch()} />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" disabled={createMutation.mutation.isPending}>
                  {createMutation.mutation.isPending ? 'Creating…' : 'Create sprint'}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={createMutation.mutation.isPending}
                  onClick={() => { createKey.clear(); setCreateOpen(false); setCreateError(''); }}>Cancel</Button>
              </div>
            </form>
          )}

          {sprints.isPending && <Loading>Loading sprints…</Loading>}
          {sprints.isError && <QueryError error={sprints.error} retry={() => sprints.refetch()} />}
          {sprints.isSuccess && rows.length === 0 && (
            <Empty>{editable ? 'No sprints yet. Plan one from project work.' : 'No sprints recorded.'}</Empty>
          )}
          {rows.length > 0 && (
            <ul className="divide-y divide-border border-t border-border">
              {rows.map(sprint => (
                <li key={sprint.id} className="min-w-0">
                  <button type="button" aria-pressed={selectedId === sprint.id}
                    onClick={() => { setSelectedId(sprint.id); setEditOpen(false); setFinishOpen(false); setActionError(''); }}
                    className="flex w-full min-w-0 flex-wrap items-center gap-2 py-3 text-left hover:bg-muted/40 aria-pressed:bg-muted/40">
                    <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{sprint.name}</span>
                    <Badge tone={sprintTone(sprint.status)}>{sentenceCase(sprint.status)}</Badge>
                    <span className="inline-flex items-center gap-1 text-xs tabular-nums text-fg-3">
                      <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
                      {formatDate(sprint.startsOn)} – {formatDate(sprint.endsOn)}
                    </span>
                    <span className="text-xs text-fg-3">{sprint.itemIds.length} item{sprint.itemIds.length === 1 ? '' : 's'}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {!editable && (
            <ReadOnlyNote>
              {project.state === 'archived'
                ? 'Archived projects keep sprints read-only.'
                : project.state === 'closed'
                  ? 'Accepted projects keep sprints read-only until reopened.'
                  : 'Only the project lead can create, start or finish sprints and edit membership.'}
            </ReadOnlyNote>
          )}
        </Section>

        {selected && (
          <Section title={selected.name} aside={<Badge tone={sprintTone(selected.status)}>{sentenceCase(selected.status)}</Badge>}>
            <div className="space-y-1 text-sm text-fg-2">
              <p className="break-words">{selected.goal || 'No sprint goal recorded.'}</p>
              <p className="text-xs text-fg-3">
                {formatDate(selected.startsOn)} – {formatDate(selected.endsOn)} · {selected.itemIds.length} planned item{selected.itemIds.length === 1 ? '' : 's'}
              </p>
            </div>
            <FormError>{actionError || (startMutation.mutation.isError ? formatMutationError(startMutation.mutation.error) : '')}</FormError>

            {editable && selected.status !== 'finished' && !editOpen && (
              <div className="flex flex-wrap gap-2">
                {selected.status === 'planned' && !finishOpen && (
                  <Button size="sm" disabled={startMutation.mutation.isPending} onClick={() => startSprint(selected)}>
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    {startMutation.mutation.isPending ? 'Starting…' : 'Start sprint'}
                  </Button>
                )}
                {selected.status === 'active' && !finishOpen && (
                  <Button size="sm" variant="outline" disabled={finishMutation.mutation.isPending}
                    onClick={() => { finishKey.clear(); setNextSprintId(''); setFinishError(''); setFinishOpen(true); }}>
                    <CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />Finish sprint
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={editMutation.mutation.isPending}
                  onClick={() => startEdit(selected)}>Edit items</Button>
              </div>
            )}

            {editable && editOpen && selected.status !== 'finished' && (
              <form aria-label="Edit sprint items" onSubmit={event => submitMembership(event, selected)}
                noValidate className="space-y-3 rounded-lg border border-border p-3">
                <h3 className="text-sm font-medium text-foreground">Edit items</h3>
                <FormError>{editError || (editMutation.mutation.isError ? formatMutationError(editMutation.mutation.error) : '')}</FormError>
                <MembershipPicker items={itemList} selected={editItems} onChange={setEditItems}
                  loading={workItems.isPending} error={workItems.isError ? workItems.error : null}
                  retry={() => workItems.refetch()} />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" disabled={editMutation.mutation.isPending}>
                    {editMutation.mutation.isPending ? 'Saving…' : 'Save items'}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={editMutation.mutation.isPending}
                    onClick={() => { setEditOpen(false); setEditError(''); }}>Cancel</Button>
                </div>
              </form>
            )}

            {editable && finishOpen && selected.status === 'active' && (
              <form aria-label="Finish sprint" onSubmit={event => submitFinish(event, selected)}
                noValidate className="space-y-3 rounded-lg border border-border p-3">
                <h3 className="text-sm font-medium text-foreground">Finish sprint</h3>
                <FormError>{finishError || (finishMutation.mutation.isError ? formatMutationError(finishMutation.mutation.error) : '')}</FormError>
                <Field label="Carry unfinished items to" htmlFor="finish-next-sprint"
                  hint="Only unfinished items move. Completed items stay in this sprint.">
                  <select id="finish-next-sprint" className={selectClass} value={nextSprintId}
                    onChange={event => setNextSprintId(event.target.value)}>
                    <option value="">Backlog (no sprint)</option>
                    {plannedOthers.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
                  </select>
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" disabled={finishMutation.mutation.isPending}>
                    {finishMutation.mutation.isPending ? 'Finishing…' : 'Finish sprint'}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={finishMutation.mutation.isPending}
                    onClick={() => { finishKey.clear(); setFinishOpen(false); setFinishError(''); }}>Cancel</Button>
                </div>
              </form>
            )}
          </Section>
        )}
      </div>

      <aside className="min-w-0 space-y-1">
        <Section title="Sprint snapshots">
          {!selectedId && <p className="text-sm text-fg-3">Select a sprint to see what it held.</p>}
          {selectedId && detail.isPending && <Loading>Loading sprint snapshots…</Loading>}
          {selectedId && detail.isError && (
            <QueryError label="Sprint snapshots are unavailable." error={detail.error} retry={() => detail.refetch()} />
          )}
          {currentDetail && (
            <SnapshotView detail={currentDetail} rows={rows} itemById={itemById} />
          )}
        </Section>
      </aside>
    </div>
  );
}

function SnapshotView({
  detail,
  rows,
  itemById,
}: {
  detail: WorkSprintDetail;
  rows: WorkSprint[];
  itemById: Map<string, WorkItemSummary>;
}) {
  const sprintName = (id?: string | null) => rows.find(row => row.id === id)?.name ?? id;
  return (
    <div className="space-y-4 text-sm">
      <div>
        <h3 className="text-xs font-medium text-fg-2">At the start</h3>
        {detail.startSnapshots.length === 0 ? (
          <p className="mt-1 text-xs text-fg-3">Saved when the sprint starts.</p>
        ) : (
          <ul className="mt-1 space-y-1">
            {detail.startSnapshots.map(snap => (
              <li key={snap.itemId} className="flex min-w-0 items-baseline gap-x-3 text-xs text-fg-2">
                <span className="min-w-0 break-words">{itemLabel(snap.itemId, itemById)}</span>
                <span className="ml-auto shrink-0 text-fg-3">{statusLabel('task', snap.itemCategory)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <h3 className="text-xs font-medium text-fg-2">At the finish</h3>
        {detail.finishSnapshots.length === 0 ? (
          <p className="mt-1 text-xs text-fg-3">Saved when the sprint finishes.</p>
        ) : (
          <ul className="mt-1 space-y-1">
            {detail.finishSnapshots.map(snap => (
              <li key={snap.itemId} className="min-w-0 space-y-0.5 text-xs text-fg-2">
                <div className="flex min-w-0 items-baseline gap-x-3">
                  <span className="min-w-0 break-words">{itemLabel(snap.itemId, itemById)}</span>
                  <span className="ml-auto shrink-0 text-fg-3">{statusLabel('task', snap.itemCategory)}</span>
                </div>
                <p className="text-fg-3">
                  {snap.completedAt
                    ? `Completed ${formatDate(snap.completedAt.slice(0, 10))}`
                    : snap.carriedToSprintId
                      ? `Carried to ${sprintName(snap.carriedToSprintId)}`
                      : 'Carried to backlog'}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="text-xs text-fg-3">
        {detail.completedItemIds.length} completed · {detail.carriedItemIds.length} carried
      </p>
    </div>
  );
}
