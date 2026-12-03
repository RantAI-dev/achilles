import type { components } from '../api/schema.gen';
import type { UserProfile, WorkspaceOrganization } from '../types/achilles';
import type { WorkspaceDataSource, WorkspaceSnapshot } from './dataSource';

type MeResponse = components['schemas']['MeResponse'];

function computeInitials(displayName: string, email: string): string {
  const words = displayName.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0])[0] ?? '';
    const second = Array.from(words[1])[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }
  if (words.length === 1) {
    return (Array.from(words[0])[0] ?? '').toUpperCase();
  }
  const emailChar = Array.from(email.trim())[0] ?? '?';
  return emailChar.toUpperCase();
}

export function meToUserProfile(me: MeResponse): UserProfile {
  return {
    id: me.user.id,
    email: me.user.email,
    name: me.user.displayName,
    initials: computeInitials(me.user.displayName, me.user.email),
    orgRole: me.organization.role,
    role: '',
    departmentId: '',
    departmentName: '',
    workingHours: '',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    status: 'available',
    avatarColor: '#64748B',
  };
}

export function meToOrganization(me: MeResponse, origin = ''): WorkspaceOrganization {
  const atIndex = me.user.email.indexOf('@');
  const domain = atIndex >= 0 ? me.user.email.slice(atIndex + 1).trim() : '';
  const firstChar = Array.from(me.organization.name.trim())[0] ?? '';
  return {
    id: me.organization.id,
    name: me.organization.name,
    domain,
    appBaseUrl: origin,
    webBaseUrl: origin,
    monogram: firstChar.toUpperCase(),
    calendarSettings: {
      workingDays: [1, 2, 3, 4, 5],
      workStartHour: 9,
      workEndHour: 18,
      weekStartsOn: 1,
      holidays: [],
    },
  };
}

export function emptyDataSource(me: MeResponse, origin = ''): WorkspaceDataSource {
  return {
    id: `api-empty:${me.user.id}`,
    mode: 'api',
    loadInitialSnapshot: (): WorkspaceSnapshot => ({
      organization: meToOrganization(me, origin),
      users: [meToUserProfile(me)],
      teams: [],
      spaces: [],
      departments: [],
      groups: [],
      projects: [],
      sprints: [],
      assets: [],
      baseRecords: [],
      baseAccounts: [],
      baseMilestones: [],
      baseCustomTables: [],
      baseApps: [],
      baseAutomations: [],
      baseTemplates: [],
      channels: [],
      messages: [],
      emails: [],
      calendarEvents: [],
      meetingRooms: [],
      meetings: [],
      tasks: [],
      approvals: [],
      agents: [],
      agentAuditLogs: [],
      notifications: [],
      auditLogs: [],
      aiExcludedFolders: [],
      copilotSessions: [],
      externalContacts: [],
      defaultUserId: me.user.id,
    }),
  };
}
