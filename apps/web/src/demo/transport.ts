import type { DemoFetch, DemoFetchOptions } from '../api/demoRuntimeTypes';
import type { components } from '../api/schema.gen';
import orgFixture from './fixtures/org.json';
import usersFixture from './fixtures/users.json';
import {
  handleDeactivateUser,
  handleInviteUser,
  handleIssuePasswordReset,
  handleListAdminUsers,
  handleReactivateUser,
  handleSetManager,
} from './handlers/adminUsers';
import {
  type BrowserSessionState,
  handleAcceptInvite,
  handleConfirmPasswordReset,
  handleLogin,
  handleLogout,
  handleMe,
  type RequestContext,
} from './handlers/auth';
import {
  handleAcceptExternalContact,
  handleBlockExternalContact,
  handleDeleteExternalContact,
  handleGetDirectoryEntry,
  handleListDirectory,
  handleListExternalContacts,
  handleRequestExternalContact,
} from './handlers/contacts';
import {
  handleAddTeamMember,
  handleCreateTeam,
  handleDeleteTeam,
  handleGetTeam,
  handleListTeamMembers,
  handleListTeams,
  handleRemoveTeamMember,
  handleUpdateTeam,
} from './handlers/teams';
import { errorResponse, rejectBody, resolveRequestId } from './http';
import { type ContractFixturesApi, DemoStore } from './store';

export type { DemoFetch, DemoFetchOptions };

type MeResponse = components['schemas']['MeResponse'];
type OrgRole = components['schemas']['OrgRole'];
type FixtureUser = (typeof usersFixture)[number];
type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

interface RouteEntry {
  pattern: string;
  segments: string[];
  methods: Record<string, RouteHandler>;
}

const ROUTES: RouteEntry[] = [
  route('/v1/auth/me', { GET: handleMe }),
  route('/v1/auth/login', { POST: handleLogin }),
  route('/v1/auth/logout', { POST: handleLogout }),
  route('/v1/auth/invites/accept', { POST: handleAcceptInvite }),
  route('/v1/auth/password-resets/confirm', { POST: handleConfirmPasswordReset }),
  route('/v1/admin/users', { GET: handleListAdminUsers }),
  route('/v1/admin/users/invites', { POST: handleInviteUser }),
  route('/v1/admin/users/:userId', { PATCH: handleSetManager }),
  route('/v1/admin/users/:userId/deactivate', { POST: handleDeactivateUser }),
  route('/v1/admin/users/:userId/reactivate', { POST: handleReactivateUser }),
  route('/v1/admin/users/:userId/password-reset', { POST: handleIssuePasswordReset }),
  route('/v1/teams', { GET: handleListTeams, POST: handleCreateTeam }),
  route('/v1/teams/:teamId', { GET: handleGetTeam, PATCH: handleUpdateTeam, DELETE: handleDeleteTeam }),
  route('/v1/teams/:teamId/members', { GET: handleListTeamMembers, POST: handleAddTeamMember }),
  route('/v1/teams/:teamId/members/:userId', { DELETE: handleRemoveTeamMember }),
  route('/v1/contacts/directory', { GET: handleListDirectory }),
  route('/v1/contacts/directory/:userId', { GET: handleGetDirectoryEntry }),
  route('/v1/contacts/external', { GET: handleListExternalContacts, POST: handleRequestExternalContact }),
  route('/v1/contacts/external/:id', { DELETE: handleDeleteExternalContact }),
  route('/v1/contacts/external/:id/accept', { POST: handleAcceptExternalContact }),
  route('/v1/contacts/external/:id/block', { POST: handleBlockExternalContact }),
];

function route(pattern: string, methods: Record<string, RouteHandler>): RouteEntry {
  return { pattern, segments: pattern.split('/'), methods };
}

function matchRoute(
  pathname: string
): { entry: RouteEntry; params: Record<string, string> } | null {
  const parts = pathname.split('/');
  for (const entry of ROUTES) {
    if (entry.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < entry.segments.length; i += 1) {
      const expected = entry.segments[i];
      const actual = parts[i];
      if (expected.startsWith(':')) {
        if (actual === '') {
          matched = false;
          break;
        }
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { entry, params };
  }
  return null;
}

function splitUrl(path: string): { pathname: string; rawQuery: string | undefined } {
  let clean = path;
  if (path.startsWith('http://') || path.startsWith('https://')) {
    const url = new URL(path);
    return { pathname: url.pathname, rawQuery: url.search ? url.search.slice(1) : undefined };
  }
  const hashIdx = clean.indexOf('#');
  if (hashIdx !== -1) clean = clean.slice(0, hashIdx);
  const qIdx = clean.indexOf('?');
  if (qIdx === -1) return { pathname: clean, rawQuery: undefined };
  return { pathname: clean.slice(0, qIdx), rawQuery: clean.slice(qIdx + 1) };
}

/** Builds a `MeResponse` from a fixture user record and the demo organization fixture. */
export function buildDemoMe(user: FixtureUser, capabilities: readonly string[] = []): MeResponse {
  return {
    user: {
      id: user.id,
      email: user.email,
      displayName: user.name,
    },
    organization: {
      id: orgFixture.id,
      name: orgFixture.name,
      role: user.orgRole as OrgRole,
    },
    capabilities: [...capabilities],
  };
}

export const DEFAULT_DEMO_USER: FixtureUser = usersFixture[0];

function createDemoFetchWithStore(store: DemoStore, options: DemoFetchOptions = {}): DemoFetch {
  const capabilities = [...(options.capabilities ?? [])];
  const browserSessionEnabled = options.browserSession ?? true;
  const browserSession: BrowserSessionState = {
    enabled: browserSessionEnabled,
    current: browserSessionEnabled ? { userId: DEFAULT_DEMO_USER.id, orgId: orgFixture.id } : null,
  };

  const demoFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const requestId = resolveRequestId(init.headers);
    const { pathname, rawQuery } = splitUrl(path);
    const method = (init.method ?? 'GET').toUpperCase();

    const matched = matchRoute(pathname);
    if (!matched) {
      return errorResponse('not_found', requestId);
    }

    const handler = matched.entry.methods[method];
    if (!handler) {
      return errorResponse('method_not_allowed', requestId, {
        allow: Object.keys(matched.entry.methods),
      });
    }

    const rejected = rejectBody(init, requestId);
    if (rejected) return rejected;

    return handler({
      store,
      browserSession,
      capabilities,
      pathname,
      rawQuery,
      method,
      init,
      requestId,
      params: matched.params,
    });
  };

  demoFetch.reset = () => {
    store.reset();
    browserSession.current = browserSessionEnabled
      ? { userId: DEFAULT_DEMO_USER.id, orgId: orgFixture.id }
      : null;
  };

  demoFetch.setActingUser = (userId: string) => {
    if (!browserSession.enabled) return;
    const membership = store.findActingMembership(userId);
    browserSession.current = membership ? { userId: membership.userId, orgId: membership.orgId } : null;
  };

  return demoFetch;
}

/**
 * In-process `/v1` fetch handler for demo mode and the contract suite. Keeps an isolated
 * multi-org store and supports both cookie sessions and a mutable browser session.
 */
export function createDemoFetch(options: DemoFetchOptions = {}): DemoFetch {
  return createDemoFetchWithStore(new DemoStore(), options);
}

const contractStore = new DemoStore();

export const contractFetch: DemoFetch = createDemoFetchWithStore(contractStore, {
  capabilities: ['admin', 'contacts'],
  browserSession: false,
});

/**
 * The contract harness's fixtures for the demo target (tests/contract/harness.ts `ContractFixtures`),
 * bound to the same store as `contractFetch`.
 */
export const contractFixtures: ContractFixturesApi = contractStore.contractFixtures();
