import { expect, test } from 'bun:test';
import type { Team, UserProfile } from '../../../../types/achilles';
import { validateParticipation } from '../participation';

const team: Team = { id: 't', handle: 'team', name: 'Team', leadId: 'lead', memberIds: ['member'], description: '' };
const users: UserProfile[] = ['lead', 'member', 'outside'].map((id) => ({
  id, name: id, initials: id, role: '', orgRole: 'member', departmentId: 'd', departmentName: '',
  email: '', timezone: 'UTC', workingHours: '', status: 'available', avatarColor: '',
}));
const link = {
  context: 'project:p' as const, teamId: 't', contactId: 'lead',
  responsibility: 'x'.repeat(96), roles: { lead: 'x'.repeat(60) },
};

test('contact can be the directory lead, without enrolling every member', () => {
  expect(validateParticipation(link, team, users)).toBeNull();
  expect(validateParticipation({ ...link, contactId: 'member' }, team, users)).toBeTruthy();
  expect(validateParticipation({ ...link, roles: { lead: 'lead', outside: 'review' } }, team, users)).toBeTruthy();
  expect(validateParticipation(link, team, users.slice(1))).toBeTruthy();
});

test('local roles and responsibilities enforce trimmed boundaries', () => {
  for (const responsibility of [' ', 'x'.repeat(97)])
    expect(validateParticipation({ ...link, responsibility }, team, users)).toBeTruthy();
  for (const lead of [' ', 'x'.repeat(61)])
    expect(validateParticipation({ ...link, roles: { lead } }, team, users)).toBeTruthy();
});
