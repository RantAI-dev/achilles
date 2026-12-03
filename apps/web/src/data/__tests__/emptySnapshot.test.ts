import { describe, expect, it } from 'bun:test';
import type { components } from '../../api/schema.gen';
import { emptyDataSource, meToOrganization, meToUserProfile } from '../emptySnapshot';

type MeResponse = components['schemas']['MeResponse'];

const ME: MeResponse = {
  user: { id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', email: 'ada@lovelace.dev', displayName: 'Ada  King Lovelace' },
  organization: { id: '0193b2c4-0000-7000-8000-000000000001', name: 'analytical engines', role: 'admin' },
  capabilities: [],
};

describe('emptyDataSource', () => {
  it('is an api source whose snapshot holds only the signed-in person and their organization', () => {
    const source = emptyDataSource(ME, 'https://app.example.com');
    expect(source.mode).toBe('api');
    const snap = source.loadInitialSnapshot();
    expect(snap.defaultUserId).toBe(ME.user.id);
    expect(snap.users).toHaveLength(1);
    expect(snap.users[0].id).toBe(ME.user.id);
    expect(snap.organization.id).toBe(ME.organization.id);
    for (const [key, value] of Object.entries(snap)) {
      if (key === 'users' || !Array.isArray(value)) continue;
      expect({ key, length: value.length }).toEqual({ key, length: 0 });
    }
  });

  it('defaults the origin to an empty string', () => {
    const snap = emptyDataSource(ME).loadInitialSnapshot();
    expect(snap.organization.appBaseUrl).toBe('');
  });
});

describe('meToUserProfile', () => {
  it('maps the person, with initials from the first two words of the name', () => {
    const user = meToUserProfile(ME);
    expect(user).toMatchObject({
      id: ME.user.id,
      email: 'ada@lovelace.dev',
      name: 'Ada  King Lovelace',
      initials: 'AK',
      orgRole: 'admin',
      role: '',
      departmentId: '',
      departmentName: '',
      workingHours: '',
      status: 'available',
      avatarColor: '#64748B',
    });
    expect(typeof user.timezone).toBe('string');
    expect(user.timezone.length).toBeGreaterThan(0);
  });

  it('uses one letter for one word and the email for a blank name', () => {
    expect(meToUserProfile({ ...ME, user: { ...ME.user, displayName: 'ada' } }).initials).toBe('A');
    expect(meToUserProfile({ ...ME, user: { ...ME.user, displayName: '   ' } }).initials).toBe('A');
    expect(meToUserProfile({ ...ME, user: { ...ME.user, displayName: '', email: 'zed@x.io' } }).initials).toBe('Z');
  });
});

describe('meToOrganization', () => {
  it('takes the domain from the email, the urls from the origin, and a weekday calendar', () => {
    expect(meToOrganization(ME, 'https://app.example.com')).toEqual({
      id: ME.organization.id,
      name: 'analytical engines',
      domain: 'lovelace.dev',
      appBaseUrl: 'https://app.example.com',
      webBaseUrl: 'https://app.example.com',
      monogram: 'A',
      calendarSettings: { workingDays: [1, 2, 3, 4, 5], workStartHour: 9, workEndHour: 18, weekStartsOn: 1, holidays: [] },
    });
  });
});
