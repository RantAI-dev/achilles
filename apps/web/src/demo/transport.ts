import { CONTEXT_ROUTES } from './work/contexts';
import { CATALOG_ROUTES } from './work/catalog';
import { ITEM_ROUTES } from './work/items';
import { DELIVERY_ROUTES } from './work/delivery';
import { RESOURCE_ROUTES } from './work/resources';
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
  handleResendInvite,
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
  resolveCaller,
} from './handlers/auth';
import {
  handleCompleteBlob,
  handleCreateBlob,
  handleDeleteBlob,
  handleDemoBlobDownload,
  handleDemoBlobUpload,
  handleDownloadBlob,
  handleGetBlob,
} from './handlers/blobs';
import {
  handleCreateEvent,
  handleDeleteEvent,
  handleGetEvent,
  handleListEvents,
  handlePatchEvent,
} from './handlers/calendarEvents';
import { handleAddConference, handleAddOccurrenceConference, handleRemoveConference } from './handlers/calendarConference';
import { handleRemoveFromCalendar } from './handlers/calendarEventRemovals';
import { handlePropose, handleRsvp } from './handlers/calendarRsvp';
import { startReminderClock } from './calendarReminders';
import {
  handleFreeBusy,
  handleUserAvailability,
} from './handlers/calendarFreeBusy';
import { CALENDAR_ROOM_ROUTE_SPECS } from './handlers/calendarRoomRoutes';
import {
  handleCreateHoliday,
  handleDeleteHoliday,
  handleGetCalendarSettings,
  handleListHolidays,
  handlePatchCalendarSettings,
  handlePatchHoliday,
} from './handlers/calendarSettings';
import {
  handleCreateConversation,
  handleGetConversation,
  handleListConversations,
} from './handlers/chat';
import {
  handleAckBuzz,
  handleBuzzMessage,
  handleListBuzzes,
  handleListPendingBuzzes,
} from './handlers/chatBuzz';
import {
  handleArchiveConversation,
  handleUnarchiveConversation,
} from './handlers/chatArchive';
import { handleDissolveConversation } from './handlers/chatDissolve';
import {
  handleAssignOwner,
  handleListAdminConversations,
  handleRestoreConversation,
} from './handlers/adminChats';
import { handleAddMembers, handleLeaveConversation, handleListMembers } from './handlers/chatMembers';
import { handleCardAction, handlePostCard } from './handlers/chatCards';
import { handleUpdateConversationSettings } from './handlers/chatHistory';
import {
  handleChangeMemberRole,
  handleRemoveMember,
  handleTransferOwnership,
} from './handlers/chatRoles';
import { handleDownloadAttachment } from './handlers/chatAttachmentDownload';
import {
  handleListMessages,
  handleSendMessage,
} from './handlers/chatMessages';
import { handleMarkRead } from './handlers/chatRead';
import { handleListPins, handlePinMessage, handleUnpinMessage } from './handlers/chatPins';
import { handleDeleteReaction, handlePutReaction } from './handlers/chatReactions';
import { handleGetMessage, handleListReplies } from './handlers/chatThreads';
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
  handleCreateDepartment,
  handleDeleteDepartment,
  handleListDepartments,
  handleUpdateDepartment,
} from './handlers/departments';
import { CALL_ROUTE_SPECS } from './handlers/callRoutes';
import { MEETING_ROUTE_SPECS } from './handlers/meetingRoutes';
import { WORKSPACE_ROUTE_SPECS } from './handlers/workspaceRoutes';
import { createWorkspaceContractHook } from './workspaceContract';
import { handleUpdateMemberProfile } from './handlers/profile';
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
import {
  handleGetNotificationSettings,
  handleListNotifications,
  handleMarkAllNotificationsRead,
  handleMarkOneRead,
  handlePutNotificationSettings,
  handleUnreadCount,
} from './handlers/notifications';
import {
  handleAddUserGroupMember,
  handleCreateUserGroup,
  handleDeleteUserGroup,
  handleGetUserGroup,
  handleListUserGroupMembers,
  handleListUserGroups,
  handleRemoveUserGroupMember,
  handleUpdateUserGroup,
} from './handlers/userGroups';
import { handleWsTicket } from './handlers/wsTicket';
import { errorResponse, parseUuid, rejectBody, resolveRequestId } from './http';
import { createRecordingContractHook } from './recordingContractHook';
import { createContractSocketClass } from './socket';
import { type ContractFixturesApi, DemoStore } from './store';
export type { DemoFetch, DemoFetchOptions };
type MeResponse = components['schemas']['MeResponse'];
type OrgRole = components['schemas']['OrgRole'];
type FixtureUser = (typeof usersFixture)[number];
type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;
/** `[handler, 'json']` marks a method whose route carries axum's `Json` extractor. */
type MethodSpec = RouteHandler | [RouteHandler, 'json'];
interface ResolvedMethod {
  handler: RouteHandler;
  /** The method's route has a `Json` extractor, so the body checks run before the handler. */
  json: boolean;
}

interface RouteEntry {
  pattern: string;
  segments: string[];
  /** The route has the `OrgCaller` extractor, which rejects before any body extractor. */
  caller: boolean;
  methods: Record<string, ResolvedMethod>;
}

const MEETING_ROUTES: RouteEntry[] = MEETING_ROUTE_SPECS.map(([pattern, caller, methods]) => route(pattern, caller, methods));
const CALL_ROUTES: RouteEntry[] = CALL_ROUTE_SPECS.map(([pattern, caller, methods]) => route(pattern, caller, methods));
const CALENDAR_ROOM_ROUTES: RouteEntry[] = CALENDAR_ROOM_ROUTE_SPECS.map(([pattern, caller, methods]) =>
  route(pattern, caller, methods)
);
const WORKSPACE_ROUTES: RouteEntry[] = WORKSPACE_ROUTE_SPECS.map(([pattern, caller, methods]) => route(pattern, caller, methods));

const ROUTES: RouteEntry[] = [
  ...[...CONTEXT_ROUTES, ...CATALOG_ROUTES, ...ITEM_ROUTES, ...DELIVERY_ROUTES, ...RESOURCE_ROUTES].map(([pattern, caller, methods]) => route(pattern, caller, methods)),
  route('/v1/auth/me', false, { GET: handleMe }),
  route('/v1/auth/login', false, { POST: [handleLogin, 'json'] }),
  route('/v1/auth/logout', false, { POST: handleLogout }),
  route('/v1/auth/invites/accept', false, { POST: [handleAcceptInvite, 'json'] }),
  route('/v1/auth/password-resets/confirm', false, { POST: [handleConfirmPasswordReset, 'json'] }),
  route('/v1/admin/users', true, { GET: handleListAdminUsers }),
  route('/v1/admin/users/invites', true, { POST: [handleInviteUser, 'json'] }),
  route('/v1/admin/users/:userId', true, { PATCH: [handleSetManager, 'json'] }),
  route('/v1/admin/users/:userId/profile', true, { PATCH: [handleUpdateMemberProfile, 'json'] }),
  route('/v1/admin/users/:userId/deactivate', true, { POST: handleDeactivateUser }),
  route('/v1/admin/users/:userId/reactivate', true, { POST: handleReactivateUser }),
  route('/v1/admin/users/:userId/password-reset', true, { POST: handleIssuePasswordReset }),
  route('/v1/admin/users/:userId/resend-invite', true, { POST: handleResendInvite }),
  route('/v1/departments', true, { GET: handleListDepartments, POST: [handleCreateDepartment, 'json'] }),
  route('/v1/departments/:departmentId', true, {
    PATCH: [handleUpdateDepartment, 'json'],
    DELETE: handleDeleteDepartment,
  }),
  route('/v1/user-groups', true, { GET: handleListUserGroups, POST: [handleCreateUserGroup, 'json'] }),
  route('/v1/user-groups/:groupId', true, {
    GET: handleGetUserGroup,
    PATCH: [handleUpdateUserGroup, 'json'],
    DELETE: handleDeleteUserGroup,
  }),
  route('/v1/user-groups/:groupId/members', true, {
    GET: handleListUserGroupMembers,
    POST: [handleAddUserGroupMember, 'json'],
  }),
  route('/v1/user-groups/:groupId/members/:userId', true, { DELETE: handleRemoveUserGroupMember }),
  route('/v1/teams', true, { GET: handleListTeams, POST: [handleCreateTeam, 'json'] }),
  route('/v1/teams/:teamId', true, {
    GET: handleGetTeam,
    PATCH: [handleUpdateTeam, 'json'],
    DELETE: handleDeleteTeam,
  }),
  route('/v1/teams/:teamId/members', true, { GET: handleListTeamMembers, POST: [handleAddTeamMember, 'json'] }),
  route('/v1/teams/:teamId/members/:userId', true, { DELETE: handleRemoveTeamMember }),
  route('/v1/contacts/directory', true, { GET: handleListDirectory }),
  route('/v1/contacts/directory/:userId', true, { GET: handleGetDirectoryEntry }),
  route('/v1/contacts/external', true, {
    GET: handleListExternalContacts,
    POST: [handleRequestExternalContact, 'json'],
  }),
  route('/v1/contacts/external/:id', true, { DELETE: handleDeleteExternalContact }),
  route('/v1/contacts/external/:id/accept', true, { POST: handleAcceptExternalContact }),
  route('/v1/contacts/external/:id/block', true, { POST: handleBlockExternalContact }),
  route('/v1/conversations', true, { GET: handleListConversations, POST: handleCreateConversation }),
  route('/v1/conversations/:id', true, { GET: handleGetConversation }),
  route('/v1/conversations/:id/archive', true, { POST: handleArchiveConversation }),
  route('/v1/conversations/:id/unarchive', true, { POST: handleUnarchiveConversation }),
  route('/v1/conversations/:id/dissolve', true, { POST: handleDissolveConversation }),
  route('/v1/admin/conversations', true, { GET: handleListAdminConversations }),
  route('/v1/admin/conversations/:id/restore', true, { POST: handleRestoreConversation }),
  route('/v1/admin/conversations/:id/assign-owner', true, { POST: handleAssignOwner }),
  route('/v1/conversations/:id/leave', true, { POST: handleLeaveConversation }),
  route('/v1/conversations/:id/members', true, { GET: handleListMembers, POST: handleAddMembers }),
  route('/v1/conversations/:id/members/:userId', true, {
    DELETE: handleRemoveMember,
    PATCH: handleChangeMemberRole,
  }),
  route('/v1/conversations/:id/transfer-ownership', true, { POST: handleTransferOwnership }),
  route('/v1/conversations/:id/settings', true, { PATCH: handleUpdateConversationSettings }),
  route('/v1/conversations/:id/cards', true, { POST: handlePostCard }),
  route('/v1/conversations/:id/messages', true, { GET: handleListMessages, POST: handleSendMessage }),
  route('/v1/conversations/:id/messages/:messageId', true, { GET: handleGetMessage }),
  route('/v1/conversations/:id/messages/:messageId/card-actions', true, { POST: handleCardAction }),
  route('/v1/conversations/:id/messages/:messageId/replies', true, { GET: handleListReplies }),
  route('/v1/conversations/:id/messages/:messageId/buzzes', true, {
    POST: handleBuzzMessage,
    GET: handleListBuzzes,
  }),
  route('/v1/conversations/:id/messages/:messageId/buzzes/ack', true, { PUT: handleAckBuzz }),
  route('/v1/buzzes', true, { GET: handleListPendingBuzzes }),
  route('/v1/conversations/:id/messages/:messageId/reactions/:emoji', true, {
    PUT: handlePutReaction,
    DELETE: handleDeleteReaction,
  }),
  route('/v1/conversations/:id/messages/:messageId/pin', true, {
    PUT: handlePinMessage,
    DELETE: handleUnpinMessage,
  }),
  route('/v1/conversations/:id/pins', true, { GET: handleListPins }),
  route('/v1/conversations/:id/read', true, { PUT: handleMarkRead }),
  route('/v1/conversations/:id/attachments/:blobId/download', true, { GET: handleDownloadAttachment }),
  route('/v1/blobs', true, { POST: handleCreateBlob }),
  route('/v1/blobs/:id', true, { GET: handleGetBlob, DELETE: handleDeleteBlob }),
  route('/v1/blobs/:id/complete', true, { POST: handleCompleteBlob }),
  route('/v1/blobs/:id/download', true, { GET: handleDownloadBlob }),
  route('/v1/notifications', true, { GET: handleListNotifications }),
  route('/v1/notifications/unread-count', true, { GET: handleUnreadCount }),
  route('/v1/notifications/read-all', true, { POST: handleMarkAllNotificationsRead }),
  route('/v1/notifications/:id/read', true, { POST: handleMarkOneRead }),
  route('/v1/notification-settings', true, {
    GET: handleGetNotificationSettings,
    PUT: handlePutNotificationSettings,
  }),
  route('/v1/ws-ticket', true, { POST: handleWsTicket }),
  route('/v1/calendar/settings', true, {
    GET: handleGetCalendarSettings,
    PATCH: handlePatchCalendarSettings,
  }),
  route('/v1/calendar/holidays', true, {
    GET: handleListHolidays,
    POST: handleCreateHoliday,
  }),
  route('/v1/calendar/holidays/:holidayId', true, {
    PATCH: handlePatchHoliday,
    DELETE: handleDeleteHoliday,
  }),
  ...CALENDAR_ROOM_ROUTES,
  route('/v1/calendar/events', true, {
    GET: handleListEvents,
    POST: handleCreateEvent,
  }),
  route('/v1/calendar/events/:eventId', true, {
    GET: handleGetEvent,
    PATCH: handlePatchEvent,
    DELETE: handleDeleteEvent,
  }),
  route('/v1/calendar/events/:eventId/remove-from-calendar', true, { POST: handleRemoveFromCalendar }),
  route('/v1/calendar/events/:eventId/rsvp', true, { POST: handleRsvp }),
  route('/v1/calendar/events/:eventId/propose-time', true, { POST: handlePropose }),
  route('/v1/calendar/events/:eventId/conference', true, {
    POST: handleAddConference,
    DELETE: handleRemoveConference,
  }),
  route('/v1/calendar/events/:eventId/conference/occurrence', true, {
    POST: handleAddOccurrenceConference,
  }),
  route('/v1/calendar/free-busy', true, { POST: handleFreeBusy }),
  route('/v1/calendar/availability/:userId', true, { GET: handleUserAvailability }),
  ...MEETING_ROUTES,
  ...CALL_ROUTES,
  ...WORKSPACE_ROUTES,
  route('/demo-uploads/:blobId', false, { PUT: handleDemoBlobUpload }),
  route('/demo-downloads/:blobId', false, { GET: handleDemoBlobDownload }),
];

function route(pattern: string, caller: boolean, methods: Record<string, MethodSpec>): RouteEntry {
  const resolved: Record<string, ResolvedMethod> = {};
  for (const [method, spec] of Object.entries(methods)) {
    resolved[method] = Array.isArray(spec) ? { handler: spec[0], json: true } : { handler: spec, json: false };
  }
  return { pattern, segments: pattern.split('/'), caller, methods: resolved };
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

const ALLOWED_ORIGINS = new Set([
  'http://web.allowed.test',
  'http://cors.allowed.test',
  'http://localhost:5173',
]);

function checkDemoOrigin(headersInit: HeadersInit | undefined, method: string, requestId: string): Response | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  const rawOrigin = new Headers(headersInit).get('origin');
  // In-process Door 1 calls carry no Origin header; only enforce when a caller explicitly supplies one.
  if (rawOrigin === null) return null;
  if (rawOrigin.includes(',')) {
    return errorResponse('permission_denied', requestId, { message: 'The request origin is not allowed.' });
  }
  const lower = rawOrigin.trim().toLowerCase();
  const pageOrigin =
    typeof globalThis.location?.origin === 'string' && globalThis.location.origin !== 'null'
      ? globalThis.location.origin.toLowerCase()
      : null;
  if (lower === '' || lower === 'null' || (!ALLOWED_ORIGINS.has(lower) && lower !== pageOrigin)) {
    return errorResponse('permission_denied', requestId, { message: 'The request origin is not allowed.' });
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

export function createDemoFetchWithStore(store: DemoStore, options: DemoFetchOptions = {}): DemoFetch {
  const capabilities = [...(options.capabilities ?? [])];
  const browserSessionEnabled = options.browserSession ?? true;
  const browserSession: BrowserSessionState = {
    enabled: browserSessionEnabled,
    current: browserSessionEnabled ? { userId: DEFAULT_DEMO_USER.id, orgId: orgFixture.id } : null,
  };

  const env = { store, browserSession, capabilities };
  // Browser sessions fire reminders on the wall clock; the contract store is moved by its fixtures instead.
  if (browserSessionEnabled) startReminderClock(store);

  const demoFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const requestId = resolveRequestId(init.headers);
    const { pathname, rawQuery } = splitUrl(path);
    const method = (init.method ?? 'GET').toUpperCase();

    if (pathname === '/v1/calendar' || pathname.startsWith('/v1/calendar/')) {
      const originDenied = checkDemoOrigin(init.headers, method, requestId);
      if (originDenied) return originDenied;

      const auth = resolveCaller(env, init.headers, requestId);
      if (!auth.ok) return auth.response;

      if (auth.caller.role === 'guest') {
        if (pathname === '/v1/calendar/rooms' || pathname.startsWith('/v1/calendar/rooms/')) {
          // As the server: the room the path names, or the nil id (no object) when it names none.
          const roomId = parseUuid(pathname.split('/')[4] ?? '') ?? '00000000-0000-0000-0000-000000000000';
          store.audit(auth.caller.orgId, 'calendar.room_booking_blocked', 'meeting_room', roomId);
          return errorResponse('permission_denied', requestId);
        }
        if (
          pathname === '/v1/calendar/free-busy' ||
          pathname.startsWith('/v1/calendar/free-busy/') ||
          pathname === '/v1/calendar/availability' ||
          pathname.startsWith('/v1/calendar/availability/')
        ) {
          return errorResponse('permission_denied', requestId);
        }
        // Guests get permission_denied on every conference path before the path is read (the server's guard
        // order), except a DELETE of the meeting of an event they organize, which the handler then judges
        // like a member's; every other id keeps the plain refusal, so the answer names nothing.
        const ownEvent = method === 'DELETE' ? store.calendar.events.get(parseUuid(pathname.split('/')[4] ?? '') ?? '') : undefined;
        const exactConference = /^\/v1\/calendar\/events\/[^/]+\/conference$/.test(pathname);
        const guestMayRemove = exactConference && ownEvent !== undefined
          && ownEvent.orgId === auth.caller.orgId && ownEvent.organizerId === auth.caller.userId;
        if (!guestMayRemove && /^\/v1\/calendar\/events\/[^/]+\/conference(\/|$)/.test(pathname)) {
          return errorResponse('permission_denied', requestId);
        }
      }

      const matched = matchRoute(pathname);
      if (!matched) {
        return errorResponse('not_found', requestId);
      }

      const target = matched.entry.methods[method];
      if (!target) {
        return errorResponse('method_not_allowed', requestId, {
          allow: Object.keys(matched.entry.methods),
        });
      }

      return target.handler({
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
    }

    const matched = matchRoute(pathname);
    if (!matched) {
      return errorResponse('not_found', requestId);
    }

    const target = matched.entry.methods[method];
    if (!target) {
      return errorResponse('method_not_allowed', requestId, {
        allow: Object.keys(matched.entry.methods),
      });
    }

    if (pathname.startsWith('/v1/')) {
      const originDenied = checkDemoOrigin(init.headers, method, requestId);
      if (originDenied) return originDenied;
    }

    // Axum runs the `OrgCaller` extractor before `Json`, so the session is checked before the
    // body (crates/achilles-server/src/org/teams.rs:223-226) and a route without a `Json`
    // extractor ignores the body entirely (org/external.rs:258-262).
    if (matched.entry.caller) {
      const auth = resolveCaller(env, init.headers, requestId);
      if (!auth.ok) return auth.response;
    }
    if (target.json) {
      const rejected = rejectBody(init, requestId);
      if (rejected) return rejected;
    }

    return target.handler({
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
  capabilities: [
    'admin',
    'admin.chats',
    'admin.departments',
    'admin.groups',
    'calendar.events',
    'calendar.recurrence',
    // calendar.rsvp: RSVP, propose time, reminders and the conference routes; calendar.notifications:
    // the calendar notification kinds. Listed always, like the server.
    'calendar.rsvp',
    'calendar.notifications',
    'calendar.settings',
    // W3-7: in-org calls, listed exactly when meetings is.
    'calls',
    'chat',
    'contacts',
    'contacts.departments',
    'contacts.groups',
    // W3-5: the contract server runs a noop media plane, so it lists meetings; the demo matches it.
    'meetings',
    // W3-6: lobby and host controls, listed with meetings.
    'meetings.host',
    // Meeting recordings, listed exactly when meetings is (the contract server runs Egress enabled).
    'meetings.recording',
    'notifications',
    // W4-2w: Spaces, settings and assets, listed as the server lists it.
    'workspace',
  ],
  browserSession: false,
});

export const contractSocket = createContractSocketClass(contractStore);

/**
 * The contract harness's fixtures for the demo target (tests/contract/harness.ts `ContractFixtures`),
 * bound to the same store as `contractFetch`.
 */
export const contractFixtures: ContractFixturesApi = contractStore.contractFixtures();

export const contractRecordings = createRecordingContractHook(contractStore);
export const contractWorkspace = createWorkspaceContractHook(contractStore);

export const contractWork = (orgId: string) => contractStore.work.get(orgId);
