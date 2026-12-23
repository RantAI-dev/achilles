import { useMutation, useQuery } from '@tanstack/react-query';
import { createWorkResourcesClient } from '../../../api/clients/work/resources';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { formatDateOnly } from './items/labels';
import { collectWorkPages } from './pages';

export function CalendarSource({ kind, id }: { kind: 'product' | 'project' | 'item'; id: string }) {
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const cache = useWorkQueryClient();
  const { scope } = useServerNavigation();
  const queryKey = ['work', scope, 'personalCalendar', kind, id];
  const current = useQuery({
    queryKey, queryFn: ({ signal }) => client.getCalendarSource(kind, id, signal),
  }, cache);
  const save = useMutation({
    mutationKey: queryKey,
    mutationFn: (enabled: boolean) => client.setCalendarSource(kind, id, enabled),
    onSuccess: () => cache.invalidateQueries({ queryKey: ['work', scope, 'personalCalendar'] }),
  }, cache);
  if (current.isError) return <button className="text-sm text-link" onClick={() => void current.refetch()}>
    Retry calendar preference
  </button>;
  return <div className="my-2 text-sm">
    <label className="inline-flex min-h-9 items-center gap-2">
      <input type="checkbox" checked={current.data?.enabled ?? false}
        disabled={!current.data || save.isPending || current.isFetching}
        onChange={event => save.mutate(event.target.checked)} />
      Show in My calendar
    </label>
    {save.isError && <p role="alert">Couldn’t update your calendar. Try again.</p>}
  </div>;
}

export function PersonalWorkDates({ dates }: { dates: readonly string[] }) {
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const { scope, open } = useServerNavigation();
  const fromOn = dates[0] ?? '';
  const toOn = dates.at(-1) ?? '';
  const query = useQuery({
    queryKey: ['work', scope, 'personalCalendar', 'markers', fromOn, toOn],
    enabled: Boolean(fromOn && toOn),
    queryFn: ({ signal }) => collectWorkPages(cursor => client.personalMarkers({ fromOn, toOn, cursor }, signal), signal),
  }, useWorkQueryClient());
  if (query.isError) return <button className="self-start px-4 text-xs text-link" onClick={() => void query.refetch()}>
    Retry Work dates
  </button>;
  const rows = query.data?.filter(row => dates.includes(row.dateOn));
  if (!rows?.length || query.isFetching) return null;
  return <section aria-label="Work dates" className="flex shrink-0 items-center gap-2 overflow-x-auto border-b px-4 py-1 text-xs">
    <span className="whitespace-nowrap text-fg-3">Work</span>
    {rows.map(row => <button key={row.itemId + row.markerKind + row.dateOn}
      className="min-h-8 max-w-72 shrink-0 truncate rounded bg-brand-soft px-2 text-brand-text"
      disabled={!row.hasOpenAccess} onClick={() => open({ kind: 'item', id: row.itemId })}>
      {formatDateOnly(row.dateOn)} · {row.markerKind === 'publication' ? 'Publish' : 'Due'} · {row.title}
    </button>)}
  </section>;
}
