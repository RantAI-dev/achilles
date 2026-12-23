import { CalendarSource } from './CalendarSource';
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, Pin, PinOff, Unlink } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkResourcesClient, type ContextDocumentResponse } from '../../../api/clients/work/resources';
import { formatMutationError } from '../../../api/errors';
import { useRecentWorkspaceAssets } from '../../../api/queries/useRecentWorkspaceAssets';
import { Button } from '../../../components/ui/button';
import { randomUuid } from '../../../lib/randomUuid';
import { toIsoDate } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';
import { countOf, formatDateOnly, priorityLabel, STAGE_CATEGORIES, statusLabel, typeLabel } from './items/labels';

interface HubProps {
  kind: 'project' | 'product';
  id: string;
  version: number;
  readOnly: boolean;
}

function QueryMessage({ query }: { query: { isError: boolean; isLoading: boolean; refetch(): Promise<unknown> } }) {
  if (query.isLoading) return <p role="status" className="p-4 text-sm text-fg-3">Loading…</p>;
  if (!query.isError) return null;
  return <div role="alert" className="flex items-center gap-2 p-4 text-sm">
    Couldn’t load this view.
    <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>
  </div>;
}

export function ServerDocs({ id, kind, version, readOnly }: HubProps) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const app = useAchilles();
  const workspace = useAccess().route('workspace') === 'api';
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const [selection, select] = useState({ id: '', key: '' });
  const [unlink, confirmUnlink] = useState<string | null>(null);
  const assets = useRecentWorkspaceAssets({ kind: ['doc'] }, { enabled: workspace && !readOnly });
  const links = useQuery({
    queryKey: ['work', scope, 'documents', kind, id, version],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listDocuments(kind, id, { cursor }, signal), signal),
  }, cache);
  type Action = { type: 'link' } | { type: 'pin' | 'unlink'; row: ContextDocumentResponse };
  const mutation = useMutation({
    mutationFn: async (action: Action) => {
      if (action.type === 'link') {
        await client.linkDocument(kind, id, { assetId: selection.id, expectedVersion: version }, selection.key);
      } else if (action.type === 'pin') {
        await client.patchDocument(kind, id, action.row.id, { pinned: !action.row.pinned });
      } else {
        await client.deleteDocument(kind, id, action.row.id);
      }
    },
    onSuccess() {
      select({ id: '', key: '' });
      confirmUnlink(null);
    },
    onSettled: () => cache.invalidateQueries({ queryKey: ['work'] }),
  }, cache);
  const rows = links.data ?? [];
  return <section aria-label="Linked documents" className="space-y-3 p-4 text-sm md:px-6">
    <h2 className="font-semibold">Documents</h2>
    <QueryMessage query={links} />
    {workspace && !readOnly && links.isSuccess && <form className="flex flex-wrap gap-2" onSubmit={event => {
      event.preventDefault();
      if (selection.id && !mutation.isPending) mutation.mutate({ type: 'link' });
    }}>
      <select aria-label="Workspace document" required disabled={mutation.isPending}
        className="h-9 min-w-0 max-w-full rounded-md border border-border bg-background px-2"
        value={selection.id} onChange={event => select({ id: event.target.value, key: randomUuid() })}>
        <option value="">Choose a Workspace document</option>
        {assets.assets?.filter(asset => !asset.trashedAt && asset.kind === 'doc' &&
          !rows.some(row => row.isDirect && row.assetId === asset.id))
          .map(asset => <option key={asset.id} value={asset.id}>{asset.title}</option>)}
      </select>
      <Button type="submit" size="sm" disabled={!selection.id || mutation.isPending}>Link document</Button>
    </form>}
    {mutation.isError && <p role="alert">{formatMutationError(mutation.error)}</p>}
    {links.isSuccess && !rows.length && <p className="text-fg-3">No linked documents yet.</p>}
    {links.isSuccess && rows.map(row => <div key={row.id} className="flex flex-wrap items-center gap-2 border-b border-border py-2">
      <button className="flex min-w-0 flex-1 items-center gap-2 text-left enabled:hover:underline" disabled={!workspace}
        onClick={() => app.openWorkspaceAsset(row.assetId)}>
        {row.pinned && <Pin size={14} />}<span className="truncate">{row.title}</span>
        {workspace && <ArrowUpRight size={14} />}
      </button>
      {row.viaFeature && <span className="text-xs text-fg-3">Via feature</span>}
      {!readOnly && row.canPin && <Button size="sm" variant="ghost" disabled={mutation.isPending}
        aria-label={`${row.pinned ? 'Unpin' : 'Pin'} ${row.title}`} onClick={() => mutation.mutate({ type: 'pin', row })}>
        {row.pinned ? <PinOff size={15} /> : <Pin size={15} />}
      </Button>}
      {!readOnly && row.canUnlink && <Button size="sm" variant="ghost" aria-label={`Unlink ${row.title}`}
        disabled={mutation.isPending} onClick={() => confirmUnlink(row.id)}><Unlink size={15} /></Button>}
      {unlink === row.id && <div className="flex w-full flex-wrap items-center gap-2 text-xs">
        The document stays in Workspace.
        <Button size="sm" variant="outline" onClick={() => confirmUnlink(null)}>Cancel</Button>
        <Button size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate({ type: 'unlink', row })}>Unlink</Button>
      </div>}
    </div>)}
  </section>;
}

export function ServerAgenda({ kind, id }: HubProps) {
  const { scope, open } = useServerNavigation();
  const [month, setMonth] = useState(() => new Date());
  const year = month.getFullYear();
  const index = month.getMonth();
  const fromOn = toIsoDate(new Date(Date.UTC(year, index, 1)));
  const toOn = toIsoDate(new Date(Date.UTC(year, index + 1, 0)));
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const markers = useQuery({
    queryKey: ['work', scope, 'markers', kind, id, fromOn, toOn],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listCalendarMarkers({
      fromOn, toOn, focusKind: kind, focusId: id, cursor,
    }, signal), signal),
  }, useWorkQueryClient());
  return <section aria-label="Work calendar" className="p-4 text-sm md:px-6">
    <div className="flex items-center gap-2">
      <h2 className="mr-auto font-semibold">{month.toLocaleDateString('en', { month: 'long', year: 'numeric' })}</h2>
      <Button variant="ghost" size="sm" aria-label="Previous month" onClick={() => setMonth(new Date(year, index - 1, 1))}><ChevronLeft /></Button>
      <Button variant="outline" size="sm" onClick={() => setMonth(new Date())}>Today</Button>
      <Button variant="ghost" size="sm" aria-label="Next month" onClick={() => setMonth(new Date(year, index + 1, 1))}><ChevronRight /></Button>
    </div>
    <CalendarSource kind={kind} id={id} />
    <QueryMessage query={markers} />
    {markers.isSuccess && !markers.data.length && <p className="text-fg-2">No work dates this month.</p>}
    {markers.isSuccess && markers.data.map(row => <button key={row.itemId + row.markerKind + row.dateOn}
      className="flex w-full items-baseline gap-3 border-b border-border py-3 text-left enabled:hover:bg-muted"
      disabled={!row.hasOpenAccess} onClick={() => open({ kind: 'item', id: row.itemId })}>
      <time dateTime={row.dateOn} className="w-14 shrink-0 tabular-nums text-fg-2">{formatDateOnly(row.dateOn)}</time>
      <span className="min-w-0 flex-1 break-words">
        <span className="mr-2 text-xs tabular-nums text-fg-3">{row.itemKey}</span>{row.title}
      </span>
      <span className="shrink-0 text-xs text-fg-2">{row.markerKind === 'publication' ? 'Publish' : 'Due'}</span>
    </button>)}
  </section>;
}

const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const CATEGORIES = ['triage', 'backlog', ...STAGE_CATEGORIES, 'declined'];

/** What a person reads for one report value; an empty value names what is missing. */
function reportLabel(field: string, value: unknown): string {
  if (field === 'isBlocked') return value ? 'Blocked' : 'Ready';
  const text = String(value || '');
  if (field === 'team') return text || 'No team';
  if (field === 'type') return typeLabel(text);
  return field === 'priority' ? priorityLabel(text) : statusLabel('task', text);
}

/** Statuses and priorities follow their own order; everything else puts the largest group first. */
function byReportOrder(field: string) {
  const order = field === 'status' ? CATEGORIES : field === 'priority' ? PRIORITIES : [];
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return (a: [string, number], b: [string, number]) =>
    rank(a[0]) - rank(b[0]) || b[1] - a[1] || a[0].localeCompare(b[0]);
}

export function ServerDashboard({ id, kind }: HubProps) {
  const { scope, open } = useServerNavigation();
  const [group, setGroup] = useState('status');
  const [selected, setSelected] = useState<string | null>(null);
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const query = useQuery({
    queryKey: ['work', scope, 'report', kind, id],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listBaseWorkItems({
      focusKind: kind, focusId: id, fields: 'id,key,title,status,priority,team,type,isBlocked', cursor,
    }, signal), signal),
  }, useWorkQueryClient());
  const rows: Record<string, unknown>[] = query.isSuccess ? query.data : [];
  const keyOf = (row: Record<string, unknown>) => String(row[group] || '');
  const counts = new Map<string, { value: unknown; count: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    counts.set(key, { value: row[group], count: (counts.get(key)?.count ?? 0) + 1 });
  }
  const groups = Array.from(counts, ([key, entry]): [string, number] => [key, entry.count]).sort(byReportOrder(group));
  return <section aria-label="Base work dashboard" className="space-y-3 p-4 text-sm md:px-6">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto font-semibold">Work by {group === 'isBlocked' ? 'readiness' : group}</h2>
      <select value={group} aria-label="Group work by" className="rounded-md border border-border bg-background p-2"
        onChange={event => { setSelected(null); setGroup(event.target.value); }}>
        <option value="status">Status</option><option value="priority">Priority</option>
        <option value="team">Team</option><option value="type">Type</option><option value="isBlocked">Readiness</option>
      </select>
    </div>
    <QueryMessage query={query} />
    {query.isSuccess && <p className="text-xs text-fg-3">{countOf(rows.length, 'work item')}. Select a bar to list its work.</p>}
    {groups.map(([key, count]) => <button key={key} aria-pressed={selected === key}
      onClick={() => setSelected(selected === key ? null : key)}
      className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-md p-2 text-left hover:bg-muted aria-pressed:bg-brand-soft">
      <span className="w-28 shrink-0 truncate">{reportLabel(group, counts.get(key)?.value)}</span>
      <span className="flex-1 rounded bg-muted"><span className="block h-2 rounded bg-primary" style={{ width: `${100 * count / rows.length}%` }} /></span>
      <span className="tabular-nums">{count}</span>
    </button>)}
    <div className="divide-y divide-border border-t border-border">
      {rows.filter(row => selected === null || keyOf(row) === selected).map(row => <button key={String(row.id)}
        className="flex w-full items-baseline gap-3 py-2.5 text-left hover:bg-muted"
        onClick={() => open({ kind: 'item', id: String(row.id) })}>
        <span className="w-16 shrink-0 text-xs tabular-nums text-fg-3">{String(row.key)}</span>
        <span className="min-w-0 break-words">{String(row.title)}</span>
      </button>)}
    </div>
  </section>;
}
