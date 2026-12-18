import { CalendarSource } from './CalendarSource';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkItemsClient } from '../../../api/clients/work/items';
import { ServerRequests } from '../../approvals/serverRequests';
import { writeWorkNav } from '../workShell/workNavStore';
import { ServerContexts } from './contexts';
import { TeamView } from './contexts/TeamView';
import { ServerDelivery } from './delivery';
import { ServerItemResources } from './resources';
import { ServerItems } from './items';
import { serverLocation, useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';
import { ServerContextPage } from './ServerContextPage';
import type { ServerCatalogProps } from './contract';

function ProductOverview({ product, open }: ServerCatalogProps) {
  return <section className="space-y-4 p-4 text-sm">
    <h2 className="font-medium">Vision</h2><p>{product.vision || 'No vision recorded.'}</p>
    <h2 className="font-medium">Audience</h2><p>{product.audience || 'No audience recorded.'}</p>
    <button className="text-link" onClick={() => open({ kind: 'product', id: product.id, tab: 'work' })}>
      View product work
    </button>
  </section>;
}

function TeamSchedule({ teamId }: { teamId: string }) {
  const { scope, productId, projectId, open } = useServerNavigation();
  const api = createWorkItemsClient(useFeatureTransport('tasks'));
  const [publication, setPublication] = useState(true);
  const result = useQuery({
    queryKey: ['work', scope, 'teamDates', teamId, productId, projectId],
    queryFn: ({ signal }) => collectWorkPages(cursor => api.listWorkItems({
      teamId, productId, projectId, cursor, archive: 'exclude',
    }, signal), signal),
  }, useWorkQueryClient());
  if (result.isError) return <button className="p-4 text-sm" onClick={() => void result.refetch()}>Retry team calendar</button>;
  if (result.isPending) return <p role="status">Loading calendar…</p>;
  const rows = result.data.filter(row => row.typeKey !== 'epic' && !['done', 'declined'].includes(row.category))
    .map(row => ({ row, date: (publication && row.publishOn) || row.dueOn || 'Unscheduled' }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return <section aria-label="Team calendar" className="h-full overflow-auto p-4 pb-24 text-sm">
    <select className="mb-3 rounded border bg-background p-2" aria-label="Show dates by"
      onChange={event => setPublication(event.target.value === 'publication')} value={publication ? 'publication' : 'deadline'}>
      <option value="publication">Publication</option>
      <option value="deadline">Deadline</option>
    </select>
    {!rows.length && <p>No open work for this team.</p>}
    {rows.map(({ row, date }) => <button key={row.id} className="flex w-full flex-wrap gap-2 border-b py-3 text-left"
      onClick={() => open({ kind: 'item', id: row.id })}>
      <span className="tabular-nums">{date}</span>
      <span className="text-fg-3">{date === 'Unscheduled' ? '' : publication && row.publishOn ? 'Publication' : 'Deadline'}</span>
      {row.title}
    </button>)}
  </section>;
}

export function ServerWork() {
  const { state, scope, open, navigate, projectId, productId } = useServerNavigation();
  const { view, teamPage, itemId } = state;
  const access = useAccess();
  useEffect(() => {
    const restore = () => {
      if (window.location.pathname.startsWith('/tasks')) {
        writeWorkNav(scope, serverLocation(window.location.pathname, window.location.search));
      }
    };
    restore();
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [scope]);

  const items = <ServerItems renderResources={item => <>
    <CalendarSource kind="item" id={item.id} />
    <ServerItemResources item={item} />
  </>} itemId={itemId ?? undefined}
    projectId={view.kind === 'project' ? view.id : projectId}
    productId={view.kind === 'product' ? view.id : view.kind === 'project' ? undefined : productId}
    teamId={teamPage?.kind === 'team' ? teamPage.teamId : undefined}
    mine={view.kind === 'my' && !itemId}
    onOpen={id => id ? open({ kind: 'item', id }) : navigate({ ...state, itemId: null })} />;
  if (itemId) return items;
  if (view.kind === 'portfolio') return <ServerContexts view="portfolio" open={open} />;
  if (view.kind === 'teams' && teamPage?.kind !== 'roster') {
    if (!teamPage) return <ServerContexts view="directory" open={open} />;
    const { teamId, tab } = teamPage;
    return <TeamView view="team" teamId={teamId} tab={tab} open={open}>
      {tab === 'work' && items}
      {tab === 'calendar' && <TeamSchedule teamId={teamId} />}
      {tab === 'intake' && access.route('approvals') === 'api' && <ServerRequests teamId={teamId} open={open} />}
    </TeamView>;
  }
  const context = teamPage?.kind === 'roster' ? {
    kind: teamPage.context.startsWith('project:') ? 'project' as const : 'product' as const,
    id: teamPage.context.slice(8), tab: 'teams',
  } : view;
  if (context.kind === 'product' || context.kind === 'project') {
    return <ServerContextPage {...context} Contexts={ServerContexts} Delivery={ServerDelivery} Catalog={ProductOverview}>
      {items}
    </ServerContextPage>;
  }
  return items;
}
