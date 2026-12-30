import { useTeams } from '../../../../api/queries/useTeams';

/** The choice for a team that is not in the list: it is hidden from the viewer, or the list is on its way. */
export function MissingTeamOption({ teamId }: { teamId: string }) {
  const loading = useTeams().isLoading;
  return <option value={teamId}>{loading ? 'Loading team…' : 'Team not available'}</option>;
}
