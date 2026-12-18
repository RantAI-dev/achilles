import { useQuery } from '@tanstack/react-query';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';

export function PersonRoles({ userId }: { userId: string }) {
  const { scope, open } = useServerNavigation();
  const client = createWorkContextsClient(useFeatureTransport('tasks'));
  const roles = useQuery({
    queryKey: ['work', scope, 'roles', userId],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listPersonRoles(userId, { cursor }, signal), signal),
  }, useWorkQueryClient());
  if (roles.isError) return <button className="mt-4 text-xs text-link" onClick={() => void roles.refetch()}>
    Retry loading Work roles
  </button>;
  if (roles.isFetching || !roles.data?.length) return null;
  return <section className="mt-6" aria-label="Roles across Achilles">
    <h3 className="mb-2 text-xs font-medium text-fg-3">Roles across Achilles</h3>
    {roles.data.map(role => {
      const kind = role.contextType;
      if (kind !== 'project' && kind !== 'product') return null;
      const teamId = role.teamId;
      return <div key={role.id} className="flex flex-wrap items-center gap-x-2 border-b py-2 text-xs">
        <button className="max-w-full truncate font-medium hover:underline"
          aria-label={`Open ${role.name} roster`}
          onClick={() => open({ kind: 'teams', context: `${kind}:${role.contextId}` })}>{role.name}</button>
        {teamId ? <button className="max-w-full truncate text-link hover:underline"
          onClick={() => open({ kind: 'team', id: teamId, tab: 'members' })}>{role.teamName}</button> : 'Individual'}
        <span className="break-words text-fg-2">{role.roleLabel}</span>
        {role.responsibility && <p className="w-full break-words text-fg-3">{role.responsibility}</p>}
      </div>;
    })}
  </section>;
}
