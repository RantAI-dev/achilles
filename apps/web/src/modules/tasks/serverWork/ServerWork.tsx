import { QueryClientProvider } from '@tanstack/react-query';
import { CalendarSource } from './CalendarSource';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../api/AccessProvider';
import { Button } from '../../../components/ui/button';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkItemsClient } from '../../../api/clients/work/items';
import { ServerRequests } from '../../approvals/serverRequests';
import { useAchilles } from '../../../store/AchillesContext';
import { useWorkPageHistory } from '../workShell/useWorkPageHistory';
import { clearPendingWorkItem, usePendingWorkItem, writeWorkNav } from '../workShell/workNavStore';
import { ServerContexts } from './contexts';
import { TeamView } from './contexts/TeamView';
import { ServerDelivery } from './delivery';
import { ServerItemResourcesProvider } from './resources';
import { ServerItems } from './items';
import { formatDateOnly } from './items/labels';
import { serverLocation, useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';
import { ServerContextPage } from './ServerContextPage';
import { ServerCatalog } from './catalog';
import { ServerScheduleTime } from './scheduling';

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
  if (result.isError) return <div role="alert" className="flex items-center gap-2 p-4 text-sm md:px-6">
    Couldn’t load the team calendar.
    <Button variant="outline" size="sm" onClick={() => void result.refetch()}>Retry</Button>
  </div>;
  if (result.isPending) return <p role="status" className="p-4 text-sm text-fg-3 md:px-6">Loading calendar…</p>;
  const rows = result.data.filter(row => row.typeKey !== 'epic' && !['done', 'declined'].includes(row.category))
    .map(row => ({ row, date: (publication && row.publishOn) || row.dueOn || '' }))
    .sort((a, b) => Number(!a.date) - Number(!b.date) || a.date.localeCompare(b.date));
  return <section aria-label="Team calendar" className="h-full overflow-auto p-4 pb-24 text-sm md:px-6">
    <label className="mb-3 inline-flex items-center gap-2 text-fg-2">
      Show dates by
      <select className="h-9 rounded-md border border-border bg-background px-2 text-foreground"
        onChange={event => setPublication(event.target.value === 'publication')} value={publication ? 'publication' : 'deadline'}>
        <option value="publication">Publication</option>
        <option value="deadline">Deadline</option>
      </select>
    </label>
    {!rows.length && <p className="text-fg-2">No open work for this team.</p>}
    {rows.map(({ row, date }) => <button key={row.id}
      className="flex w-full items-baseline gap-3 border-b border-border py-3 text-left hover:bg-muted"
      onClick={() => open({ kind: 'item', id: row.id })}>
      <span className="w-24 shrink-0 tabular-nums text-fg-2">{date ? formatDateOnly(date) : 'No date'}</span>
      <span className="min-w-0 flex-1 break-words">
        <span className="mr-2 text-xs tabular-nums text-fg-3">{row.key}</span>{row.title}
      </span>
      {date && <span className="shrink-0 text-xs text-fg-2">{publication && row.publishOn ? 'Publish' : 'Due'}</span>}
    </button>)}
  </section>;
}

export function ServerWork() {
  const client = useWorkQueryClient();
  return <QueryClientProvider client={client}><WorkRoutes /></QueryClientProvider>;
}

function WorkRoutes() {
  const { state, scope, open, navigate, focusKey, setFocus, projectId, productId } = useServerNavigation();
  useWorkPageHistory(focusKey, setFocus, useAchilles().currentUser.id);
  const { view, teamPage, itemId } = state;
  const access = useAccess();
  const pendingItem = usePendingWorkItem();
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

  useEffect(() => {
    if (!pendingItem) return;
    clearPendingWorkItem(pendingItem.seq);
    open({ kind: 'item', id: pendingItem.id });
  }, [pendingItem, open]);

  const items = <ServerItems
    renderDetailResources={(item, people, children) => (
      <ServerItemResourcesProvider
        item={item}
        people={people}
        extras={
          <>
            <CalendarSource kind="item" id={item.id} />
            {access.route('calendar') === 'api' && <ServerScheduleTime item={item} />}
          </>
        }
      >
        {children}
      </ServerItemResourcesProvider>
    )}
    itemId={itemId ?? undefined}
    projectId={view.kind === 'project' ? view.id : projectId}
    productId={view.kind === 'product' ? view.id : view.kind === 'project' ? undefined : productId}
    openOnly={teamPage?.kind === 'team' && teamPage.openOnly}
    teamId={teamPage?.kind === 'team' ? teamPage.teamId : undefined}
    mine={view.kind === 'my'}
    personalBucket={view.kind === 'my' ? view.bucket : undefined}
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
    return <ServerContextPage {...context} Contexts={ServerContexts} Delivery={ServerDelivery} Catalog={ServerCatalog}>
      {items}
    </ServerContextPage>;
  }
  return items;
}
