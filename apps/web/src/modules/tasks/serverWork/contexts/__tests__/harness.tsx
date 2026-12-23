import React from 'react';
import { render } from '@testing-library/react';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../../../api/runtime';
import { API_ONLY } from '../../../../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource, WorkspaceSnapshot } from '../../../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import type { Team, UserProfile } from '../../../../../types/achilles';

export const OWNER: UserProfile = {
  id: 'u-owner',
  name: 'Ada Owner',
  initials: 'AO',
  role: 'Product lead',
  orgRole: 'owner',
  departmentId: 'd-product',
  departmentName: 'Product',
  email: 'ada@example.test',
  timezone: 'UTC',
  workingHours: '09:00-17:00',
  status: 'available',
  avatarColor: '#6d28d9',
};

export const MEMBER: UserProfile = {
  id: 'u-member',
  name: 'Ben Member',
  initials: 'BM',
  role: 'Engineer',
  orgRole: 'member',
  departmentId: 'd-eng',
  departmentName: 'Engineering',
  email: 'ben@example.test',
  timezone: 'UTC',
  workingHours: '09:00-17:00',
  status: 'available',
  avatarColor: '#0f766e',
};

export const PRIYA: UserProfile = {
  id: 'u-priya',
  name: 'Priya Shah',
  initials: 'PS',
  role: 'Finance partner',
  orgRole: 'member',
  departmentId: 'd-finance',
  departmentName: 'Finance',
  email: 'priya@example.test',
  timezone: 'UTC',
  workingHours: '09:00-17:00',
  status: 'available',
  avatarColor: '#b45309',
};

export const NEWBIE: UserProfile = {
  id: 'u-new',
  name: 'Nora New',
  initials: 'NN',
  role: 'QA analyst',
  orgRole: 'member',
  departmentId: 'd-eng',
  departmentName: 'Engineering',
  email: 'nora@example.test',
  timezone: 'UTC',
  workingHours: '09:00-17:00',
  status: 'available',
  avatarColor: '#be123c',
};

export const GUEST: UserProfile = {
  id: 'u-guest',
  name: 'Gus Guest',
  initials: 'GG',
  role: 'External reviewer',
  orgRole: 'guest',
  departmentId: '',
  departmentName: '',
  email: 'gus@example.test',
  timezone: 'UTC',
  workingHours: '',
  status: 'available',
  avatarColor: '#475569',
};

export const DIRECTORY_USERS = [OWNER, MEMBER, PRIYA, NEWBIE, GUEST];

export const ALPHA_TEAM: Team = {
  id: 't-alpha',
  name: 'Alpha Squad',
  handle: 'alpha',
  description: 'Launch coordination',
  leadId: MEMBER.id,
  memberIds: [OWNER.id, MEMBER.id],
};

export const BETA_TEAM: Team = {
  id: 't-beta',
  name: 'Beta Team',
  handle: 'beta',
  description: 'Sales enablement',
  leadId: OWNER.id,
  memberIds: [OWNER.id],
};

export const DIRECTORY_TEAMS = [ALPHA_TEAM, BETA_TEAM];

export function makeDataSource(activeUser: UserProfile = OWNER): WorkspaceDataSource {
  const base = seedWorkspaceDataSource.loadInitialSnapshot();
  const snapshot: WorkspaceSnapshot = {
    ...base,
    organization: { ...base.organization, id: 'org-contexts-test', name: 'Context Test Org' },
    users: DIRECTORY_USERS.map((user) => ({ ...user })),
    teams: DIRECTORY_TEAMS.map((team) => ({ ...team, memberIds: [...team.memberIds] })),
    projects: [],
    tasks: [],
    defaultUserId: activeUser.id,
  };
  return {
    id: `contexts-test-${activeUser.id}`,
    mode: 'api',
    loadInitialSnapshot: () => snapshot,
  };
}

export type RouteHandler = (
  body: unknown,
  headers: Record<string, string>,
) => Response | Promise<Response>;

export interface RecordedCall {
  key: string;
  body: unknown;
  headers: Record<string, string>;
}

export function scriptedRoutes(
  routes: Record<string, RouteHandler>,
  options: {
    migrated?: readonly string[];
    capabilities?: readonly string[];
  } = {},
) {
  const calls: RecordedCall[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = Object.fromEntries(
      Array.from(new Headers(init?.headers).entries()).map(([name, value]) => [name.toLowerCase(), value]),
    );
    calls.push({ key, body, headers });
    const route = routes[key];
    if (route) return route(body, headers);
    return new Response(
      JSON.stringify({ error: { code: 'not_found', message: 'Not found.', requestId: 'r-test' } }),
      { status: 404, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' } },
    );
  };
  const runtime = createAppRuntime(API_ONLY, null, {
    fetch,
    migrated: options.migrated ?? ['tasks'],
  });
  const capabilities = options.capabilities ?? ['tasks'];
  runtime.setCapabilities(capabilities);
  return { runtime, calls, routes, capabilities };
}

export function mountServerContexts(
  ui: React.ReactNode,
  options: {
    routes: Record<string, RouteHandler>;
    migrated?: readonly string[];
    capabilities?: readonly string[];
    activeUser?: UserProfile;
  },
) {
  const scripted = scriptedRoutes(options.routes, options);
  render(
    <RuntimeProvider runtime={scripted.runtime}>
      <AccessProvider
        config={API_ONLY}
        capabilities={scripted.capabilities}
        migrated={options.migrated ?? ['tasks']}
      >
        <AchillesProvider dataSource={makeDataSource(options.activeUser ?? OWNER)}>
          {ui}
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>,
  );
  return scripted;
}

export function ok<T>(value: T, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

export function fail(status: number, code: string, message = 'Request failed.') {
  return new Response(
    JSON.stringify({ error: { code, message, requestId: 'r-test' } }),
    { status, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' } },
  );
}

export function noContent() {
  return new Response(null, { status: 204 });
}
