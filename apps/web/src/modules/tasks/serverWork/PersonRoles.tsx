import { useQuery } from '@tanstack/react-query';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';
import { ProfileRoleRow, ProfileRoles } from '../workTeams/ui/ProfileRoleRow';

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
  return <ProfileRoles>
    {roles.data.map(role => {
      const kind = role.contextType;
      if (kind !== 'project' && kind !== 'product') return null;
      const teamId = role.teamId;
      return <ProfileRoleRow key={role.id} contextKey={`${kind}:${role.contextId}`} contextName={role.name}
        onOpenRoster={() => open({ kind: 'teams', context: `${kind}:${role.contextId}` })}
        team={teamId ? { name: role.teamName ?? '', onOpen: () => open({ kind: 'team', id: teamId, tab: 'members' }) } : undefined}
        role={role.roleLabel} responsibility={role.responsibility} />;
    })}
  </ProfileRoles>;
}
