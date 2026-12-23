import { ServerWorkCopilot } from './copilot';
import { TeamIcon } from '../workTeams/TeamIcon';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlarmClock, CalendarDays, CheckCircle2, Inbox, Layers, LayoutDashboard, Sun, Users } from 'lucide-react';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { Select } from '../../../components/ui/select';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';

export function ServerSidebar() {
  const { scope, state, open, navigate, productId, projectId } = useServerNavigation();
  const [filter, setFilter] = useState('all');
  const client = createWorkContextsClient(useFeatureTransport('tasks'));
  const teams = useQuery({
    queryKey: ['work', scope, 'myTeams', projectId, productId],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listWorkTeams({
      mine: true, projectId, productId, cursor,
    }, signal), signal),
  }, useWorkQueryClient());
  const rows = teams.isError ? [] : teams.data?.filter(team => filter === 'all' || team.isPinned);
  const button = 'flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-[13px] hover:bg-sidebar-accent aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand-text';
  return <nav aria-label="Work" className="flex-1 overflow-y-auto px-2 py-3">
    <h2 className="sr-only">Work</h2>
    <ServerWorkCopilot />
    <h3 className="mt-3 px-2 pb-1 text-xs font-medium text-fg-3">My work</h3>
    {([
      ['all', 'All', Inbox], ['today', 'Today', Sun], ['upcoming', 'Upcoming', CalendarDays],
      ['overdue', 'Overdue', AlarmClock], ['completed', 'Completed', CheckCircle2],
    ] as const).map(([bucket, title, Icon]) => (
      <button key={bucket} className={button}
        aria-current={state.view.kind === 'my' && state.view.bucket === bucket && !state.teamPage ? 'page' : undefined}
        onClick={() => navigate({ view: { kind: 'my', bucket }, itemId: null })}>
        <Icon size={16} />{title}
      </button>
    ))}
    <h3 className="mt-4 px-2 pb-1 text-xs font-medium text-fg-3">Workspace</h3>
    {([
      ['all', 'All Work', Layers], ['portfolio', 'Portfolio', LayoutDashboard],
    ] as const).map(([kind, title, Icon]) => (
      <button key={kind} className={button} aria-current={state.view.kind === kind ? 'page' : undefined}
        onClick={() => open({ kind })}><Icon size={16} />{title}</button>
    ))}
    {productId && <button className={button} onClick={() => open({ kind: 'product', id: productId, tab: 'catalog' })}>
      <Layers size={16} />Product catalog
    </button>}
    {projectId && <button className={button} onClick={() => open({ kind: 'project', id: projectId, tab: 'overview' })}>
      <LayoutDashboard size={16} />Project overview
    </button>}
    <div className="mt-4 flex items-center justify-between px-2 text-xs text-fg-3">
      My teams
      <Select variant="property" aria-label="Filter my teams" value={filter} onValueChange={setFilter}
        options={[{ value: 'all', label: 'All' }, { value: 'pinned', label: 'Pinned' }]} />
    </div>
    {teams.isError ? <button className={button} onClick={() => void teams.refetch()}>Retry loading teams</button>
      : rows?.map(team => <button key={team.id} className={button} onClick={() => open({ kind: 'team', id: team.id })}
        aria-current={state.teamPage?.kind === 'team' && state.teamPage.teamId === team.id ? 'page' : undefined}>
        <TeamIcon name={team.name} id={team.id} /><span className="truncate">{team.name}</span>
        <span className="ml-auto text-xs tabular-nums text-fg-3">{team.openCount}</span>
      </button>)}
    {!teams.isError && rows?.length === 0 && <p className="p-2 text-xs text-fg-3">{filter === 'all' ? 'No teams' : 'No pinned teams'}</p>}
    <button className={button} onClick={() => open({ kind: 'directory' })}><Users size={16} />Browse all teams</button>
  </nav>;
}
