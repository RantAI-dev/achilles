import { isTeamMember } from '../../../lib/permissions';
import type { LinkCheck } from './contract';

export function validRole(role: string) {
  const length = role.trim().length;
  return length > 0 && length <= 60;
}

export const validateParticipation: LinkCheck = (value, team, users) => {
  if (value.teamId !== team.id) return 'Choose a directory team.';
  const length = value.responsibility.trim().length;
  if (!length || length > 96) return 'Enter a responsibility of 1 to 96 characters.';
  if (!value.contactId || !Object.hasOwn(value.roles, value.contactId))
    return 'Choose a contact and give them a role.';
  const active = new Set(users.map((user) => user.id));
  for (const [id, role] of Object.entries(value.roles)) {
    if (!active.has(id) || !isTeamMember(id, team)) return 'Choose only current team members.';
    if (!validRole(role)) return 'Enter a role of 1 to 60 characters for each participant.';
  }
  return null;
};
