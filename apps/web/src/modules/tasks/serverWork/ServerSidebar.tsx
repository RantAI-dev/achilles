import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Inbox, Layers, LayoutDashboard, Users } from 'lucide-react';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { Select } from '../../../components/ui/select';
import { useAccess } from '../../../api/AccessProvider';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';

export function ServerSidebar() {
  const { scope, state, open, productId, projectId } = useServerNavigation();
  const access = useAccess();
  const [filter, setFilter] = useState('all');
  const client = createWorkContextsClient(useFeatureTransport('tasks'));
  const teams = useQuery({
    queryKey: ['work', scope, 'myTeams', projectId, productId],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listWorkTeams({
      mine: true, projectId, productId, cursor,
    }, signal), signal),
  }, useWorkQueryClient());
  const rows = teams.data?.filter(team => filter === 'all' || team.isPinned);
  const button = 'flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-[13px] hover:bg-sidebar-accent aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand-text';
  return <nav aria-label="Work" className="flex-1 overflow-y-auto px-2 py-3">
    <h2 className="sr-only">Work</h2>
    {([
      ['my', 'My work', Inbox], ['all', 'All Work', Layers], ['portfolio', 'Portfolio', LayoutDashboard],
    ] as const).map(([kind, title, Icon]) => (
      <button key={kind} className={button} aria-current={state.view.kind === kind ? 'page' : undefined}
        onClick={() => open({ kind })}><Icon size={16} />{title}</button>
    ))}
    {access.canAccess('approvals') && <button className={button} onClick={() => open({ kind: 'requests' })}>
      <Inbox size={16} />Requests
    </button>}
    <div className="mt-4 flex items-center justify-between px-2 text-xs text-fg-3">
      My teams
      <Select variant="property" aria-label="Filter my teams" value={filter} onValueChange={setFilter}
        options={[{ value: 'all', label: 'All' }, { value: 'pinned', label: 'Pinned' }]} />
    </div>
    {teams.isError ? <button className={button} onClick={() => void teams.refetch()}>Retry loading teams</button>
      : rows?.map(team => <button key={team.id} className={button} onClick={() => open({ kind: 'team', id: team.id })}
        aria-current={state.teamPage?.kind === 'team' && state.teamPage.teamId === team.id ? 'page' : undefined}>
        <Users size={16} /><span className="truncate">{team.name}</span>
        <span className="ml-auto text-xs tabular-nums text-fg-3">{team.openCount}</span>
      </button>)}
    {!teams.isError && rows?.length === 0 && <p className="p-2 text-xs text-fg-3">{filter === 'all' ? 'No teams' : 'No pinned teams'}</p>}
    <button className={button} onClick={() => open({ kind: 'directory' })}><Users size={16} />Browse all teams</button>
  </nav>;
}
