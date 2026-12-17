import type { Team } from '../../types/achilles';

/** Everyone in a team, lead first, without repeats: the lead is not always listed among the members. */
export function teamMemberIds(team: Pick<Team, 'leadId' | 'memberIds'>): string[] {
  return [...new Set([team.leadId, ...team.memberIds].filter(Boolean))];
}
