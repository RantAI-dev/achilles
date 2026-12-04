import { describe, expect, it } from 'bun:test';
import type { components } from '../../api/schema.gen';
import type { UserProfile } from '../../types/achilles';
import { applyDirectoryProfile } from '../directoryProfile';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];

const FRONTEND = { id: 'dept-frontend', name: 'Frontend' };

function user(id: string, overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id,
    name: `User ${id}`,
    initials: 'UX',
    role: 'Old role',
    orgRole: 'member',
    departmentId: '',
    departmentName: '',
    email: `${id}@example.test`,
    timezone: 'UTC',
    workingHours: '',
    status: 'available',
    avatarColor: '#000000',
    ...overrides,
  };
}

function entry(overrides: Partial<DirectoryEntry> & { id: string }): DirectoryEntry {
  return {
    displayName: 'Name',
    email: 'e@example.test',
    role: 'member',
    teamIds: [],
    jobTitle: '',
    departmentId: null,
    timeZone: null,
    workingHours: null,
    ...overrides,
  };
}

describe('applyDirectoryProfile', () => {
  it('overlays job title, department, time zone and formatted working hours', () => {
    const [merged] = applyDirectoryProfile(
      [user('u1')],
      [
        entry({
          id: 'u1',
          jobTitle: 'Frontend Engineer',
          departmentId: FRONTEND.id,
          timeZone: 'Asia/Jakarta',
          workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        }),
      ],
      [FRONTEND]
    );
    expect(merged.role).toBe('Frontend Engineer');
    expect(merged.departmentId).toBe(FRONTEND.id);
    expect(merged.departmentName).toBe('Frontend');
    expect(merged.timezone).toBe('Asia/Jakarta');
    expect(merged.workingHours).toBe('Mon–Fri · 09:00–18:00');
  });

  it('clears time zone and working hours when the directory has none', () => {
    const [merged] = applyDirectoryProfile(
      [user('u1', { timezone: 'Asia/Jakarta', workingHours: '09:00–18:00' })],
      [entry({ id: 'u1', jobTitle: '', timeZone: null, workingHours: null })],
      []
    );
    expect(merged.timezone).toBe('');
    expect(merged.workingHours).toBe('');
    expect(merged.role).toBe('');
  });

  it('blanks the department name when the department is unknown or unset', () => {
    const [unknown, unset] = applyDirectoryProfile(
      [user('u1', { departmentName: 'Stale' }), user('u2', { departmentName: 'Stale' })],
      [
        entry({ id: 'u1', departmentId: 'dept-missing' }),
        entry({ id: 'u2', departmentId: null }),
      ],
      [FRONTEND]
    );
    expect(unknown.departmentId).toBe('dept-missing');
    expect(unknown.departmentName).toBe('');
    expect(unset.departmentId).toBe('');
    expect(unset.departmentName).toBe('');
  });

  it('leaves users without a directory entry unchanged and keeps their order', () => {
    const untouched = user('u2', { role: 'Keep me', timezone: 'Europe/Paris' });
    const result = applyDirectoryProfile(
      [user('u1'), untouched],
      [entry({ id: 'u1', jobTitle: 'Lead' })],
      []
    );
    expect(result.map((u) => u.id)).toEqual(['u1', 'u2']);
    expect(result[0].role).toBe('Lead');
    expect(result[1]).toBe(untouched);
  });

  it('does not mutate the input users', () => {
    const input = [user('u1')];
    applyDirectoryProfile(input, [entry({ id: 'u1', jobTitle: 'Lead' })], []);
    expect(input[0].role).toBe('Old role');
  });
});
