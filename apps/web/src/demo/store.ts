import type { components } from '../api/schema.gen';
import { CalendarStore } from './calendarStore';
import { CallsStore } from './callsStore';
import { ChatStore } from './chatStore';
import { DirectoryStore } from './directoryStore';
import { DemoEventBus } from './eventBus';
import externalFixture from './fixtures/external.json';
import orgFixture from './fixtures/org.json';
import usersFixture from './fixtures/users.json';
import { isValidEmail, normalizeEmail } from './http';
import { DocCommentsStore } from './docCommentsStore';
import { DocVersionsStore } from './docVersionsStore';
import { DemoIdempotencyStore } from './idempotencyStore';
import { MeetingsStore } from './meetingsStore';
import { NotificationsStore } from './notificationsStore';
import { runScheduledJobs } from './scheduledJobs';
import { seedTeams } from './teamSeed';
import { WorkspaceStore } from './workspaceStore';
import { WorkspaceFilesStore } from './workspaceFiles';
import { randomUuid } from '../lib/randomUuid';

export type OrgRole = components['schemas']['OrgRole'];
export type MembershipStatus = components['schemas']['AdminUserStatus'];
export type ContactDirection = components['schemas']['ExternalContactDirection'];
export type ContactStatus = components['schemas']['ExternalContactStatus'];

// Matches PASSWORD in tests/contract/fixtures.ts so contract tests can sign fixture users in.
export const CONTRACT_PASSWORD = 'correct horse battery';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_RESEND_WINDOW_MS = 15 * 60 * 1000;
const INVITE_RESEND_LIMIT = 3;

export interface OrgRecord {
  id: string;
  name: string;
}

export interface UserRecord {
  id: string;
  email: string;
  emailNormalized: string;
  displayName: string;
  status: MembershipStatus;
  password: string | null;
  acceptAnyNonEmptyPassword: boolean;
}

export interface MembershipRecord {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  managerId: string | null;
  deactivatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdSeq: number;
}

export interface SessionRecord {
  token: string;
  userId: string;
  orgId: string;
  revokedAt: string | null;
  expiresAt: number;
}

export interface AuthTokenRecord {
  id: string;
  userId: string;
  kind: 'invite' | 'password_reset';
  token: string;
  consumedAt: string | null;
  expiresAt: number;
}

export interface TeamRecord {
  id: string;
  orgId: string;
  handle: string;
  name: string;
  description: string;
  leadId: string;
  autoSpace: boolean;
  defaultSpaceId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberRecord {
  id: string;
  orgId: string;
  teamId: string;
  userId: string;
  addedAt: string;
}

export interface ExternalContactRecord {
  id: string;
  orgId: string;
  userId: string;
  contactUserId: string | null;
  contactOrgId: string | null;
  contactEmail: string;
  contactEmailNormalized: string;
  direction: ContactDirection;
  status: ContactStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AuditRecord {
  id: string;
  seq: number;
  orgId: string;
  /** The user the row attributes the action to, where the server's audit row carries one. */
  actorId?: string;
  action: string;
  objectType: string;
  objectId: string;
  createdAt: string;
  /** Set for audit rows that carry details, such as W2-13's from and to values. Never sent to clients. */
  metadata?: Record<string, unknown>;
}

export interface ContractFixturesApi {
  createOrg(name?: string): Promise<string>;
  createUser(opts?: { orgId?: string; role?: string; status?: string }): Promise<{
    userId: string;
    orgId: string;
    email: string;
    password: string;
  }>;
  setMembership(
    orgId: string,
    userId: string,
    change: { deactivated?: boolean; managerId?: string | null }
  ): Promise<void>;
  addMembership(orgId: string, userId: string, role: string): Promise<void>;
  setAuthToken(userId: string, kind: 'invite' | 'password_reset', token: string): Promise<void>;
  addPendingOutgoingContact(orgId: string, userId: string, email: string): Promise<void>;
  auditActions(orgId: string): Promise<string[]>;
  auditRows(orgId: string): Promise<{ action: string; objectType: string; objectId: string | null }[]>;
  contactRowCount(userId: string): Promise<number>;
  setContactStatus(orgId: string, userId: string, contactUserId: string, status: 'accepted' | 'blocked'): Promise<void>;
  conversationArchive(conversationId: string): Promise<{ archivedAt: string | null; archivedBy: string | null }>;
  /** Runs the demo's scheduled jobs of one kind (scheduledJobs.ts); an unknown kind reports zeros. */
  advanceScheduledJobs(body: { orgId: string; advanceSeconds?: number; kind?: string }): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
    retried: number;
  }>;
  conversationDissolve(conversationId: string): Promise<{ dissolvedAt: string | null; dissolvedBy: string | null }>;
}

export function computeMembershipStatus(user: UserRecord, membership: MembershipRecord): MembershipStatus {
  if (membership.deactivatedAt !== null) return 'deactivated';
  if (user.status === 'active') return 'active';
  if (user.status === 'invited') return 'invited';
  return 'deactivated';
}

export class DemoStore {
  orgs = new Map<string, OrgRecord>();
  users = new Map<string, UserRecord>();
  userIdsByEmail = new Map<string, string>();
  memberships: MembershipRecord[] = [];
  sessions = new Map<string, SessionRecord>();
  authTokens: AuthTokenRecord[] = [];
  teams = new Map<string, TeamRecord>();
  teamMembers: TeamMemberRecord[] = [];
  externalContacts: ExternalContactRecord[] = [];
  auditLogs: AuditRecord[] = [];
  inviteResendWindows = new Map<string, { windowStart: number; count: number }>();
  readonly chat = new ChatStore();
  readonly notifications = new NotificationsStore();
  readonly directory = new DirectoryStore();
  readonly calendar = new CalendarStore();
  readonly meetings = new MeetingsStore();
  readonly calls = new CallsStore();
  readonly workspace = new WorkspaceStore();
  readonly workspaceFiles = new WorkspaceFilesStore();
  readonly eventBus = new DemoEventBus();
  readonly idempotency = new DemoIdempotencyStore();
  readonly docComments = new DocCommentsStore();
  readonly docVersions = new DocVersionsStore();

  private seq = 0;

  /** Example data only the app shows, added again after a reset; tests keep the bare fixtures. */
  seedExamples: ((store: DemoStore) => void) | null = null;

  constructor() {
    this.seedFixtures();
    this.chat.reset(this);
    this.directory.reset(this);
    this.calendar.reset(this);
    this.meetings.reset(this);
  }

  nowMs: () => number = () => Date.now();

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  reset(): void {
    this.orgs.clear();
    this.users.clear();
    this.userIdsByEmail.clear();
    this.memberships = [];
    this.sessions.clear();
    this.authTokens = [];
    this.teams.clear();
    this.teamMembers = [];
    this.externalContacts = [];
    this.auditLogs = [];
    this.inviteResendWindows.clear();
    this.seq = 0;
    this.calls.reset();
    this.eventBus.reset();
    this.idempotency.clear();
    this.notifications.reset();
    this.docComments.reset();
    this.seedFixtures();
    this.chat.reset(this);
    this.directory.reset(this);
    this.calendar.reset(this);
    this.meetings.reset(this);
    this.seedExamples?.(this);
  }

  private seedFixtures(): void {
    const now = this.nowIso();
    this.orgs.set(orgFixture.id, { id: orgFixture.id, name: orgFixture.name });

    for (const u of usersFixture) {
      const normalized = normalizeEmail(u.email);
      this.users.set(u.id, {
        id: u.id,
        email: u.email,
        emailNormalized: normalized,
        displayName: u.name,
        status: 'active',
        password: null,
        acceptAnyNonEmptyPassword: true,
      });
      this.userIdsByEmail.set(normalized, u.id);
      this.memberships.push({
        id: randomUuid(),
        orgId: orgFixture.id,
        userId: u.id,
        role: u.orgRole as OrgRole,
        managerId: u.managerId ?? null,
        deactivatedAt: null,
        createdAt: now,
        updatedAt: now,
        createdSeq: this.nextSeq(),
      });
    }

    seedTeams(this, now);
    this.workspace.reset(this);
    this.workspaceFiles.reset();
    this.docVersions.reset(this.nowMs());

    for (const extOrg of externalFixture.organizations) {
      this.orgs.set(extOrg.id, { id: extOrg.id, name: extOrg.name });
    }

    for (const extUser of externalFixture.users) {
      const normalized = normalizeEmail(extUser.email);
      this.users.set(extUser.id, {
        id: extUser.id,
        email: extUser.email,
        emailNormalized: normalized,
        displayName: extUser.name,
        status: 'active',
        password: null,
        acceptAnyNonEmptyPassword: true,
      });
      this.userIdsByEmail.set(normalized, extUser.id);
      this.memberships.push({
        id: randomUuid(),
        orgId: extUser.orgId,
        userId: extUser.id,
        role: extUser.orgRole as OrgRole,
        managerId: null,
        deactivatedAt: null,
        createdAt: now,
        updatedAt: now,
        createdSeq: this.nextSeq(),
      });
    }

    for (const c of externalFixture.contacts) {
      const requester = this.users.get(c.requesterUserId);
      const recipient = this.users.get(c.recipientUserId);
      const reqMem = this.findUserFirstMembership(c.requesterUserId);
      const recMem = this.findUserFirstMembership(c.recipientUserId);
      if (!requester || !recipient || !reqMem || !recMem) continue;

      this.externalContacts.push(
        {
          id: c.requesterRowId,
          orgId: reqMem.orgId,
          userId: requester.id,
          contactUserId: recipient.id,
          contactOrgId: recMem.orgId,
          contactEmail: recipient.email,
          contactEmailNormalized: recipient.emailNormalized,
          direction: 'outgoing',
          status: c.status as ContactStatus,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: c.recipientRowId,
          orgId: recMem.orgId,
          userId: recipient.id,
          contactUserId: requester.id,
          contactOrgId: reqMem.orgId,
          contactEmail: requester.email,
          contactEmailNormalized: requester.emailNormalized,
          direction: 'incoming',
          status: c.status as ContactStatus,
          createdAt: now,
          updatedAt: now,
        }
      );
    }
  }

  private findUserFirstMembership(userId: string): MembershipRecord | undefined {
    return this.memberships.find((m) => m.userId === userId);
  }

  findUserByEmail(rawOrNormalized: string): UserRecord | undefined {
    const normalized = normalizeEmail(rawOrNormalized);
    const id = this.userIdsByEmail.get(normalized);
    return id ? this.users.get(id) : undefined;
  }

  findMembership(orgId: string, userId: string): MembershipRecord | undefined {
    return this.memberships.find((m) => m.orgId === orgId && m.userId === userId);
  }

  oldestNonDeactivatedMembership(userId: string): MembershipRecord | undefined {
    const candidates = this.memberships.filter((m) => m.userId === userId && m.deactivatedAt === null);
    candidates.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      if (a.createdSeq !== b.createdSeq) return a.createdSeq - b.createdSeq;
      return a.orgId < b.orgId ? -1 : a.orgId > b.orgId ? 1 : 0;
    });
    return candidates[0];
  }

  oldestActiveMembership(userId: string): MembershipRecord | undefined {
    const user = this.users.get(userId);
    if (!user || user.status !== 'active') return undefined;
    return this.oldestNonDeactivatedMembership(userId);
  }

  findActingMembership(userId: string): MembershipRecord | undefined {
    const user = this.users.get(userId);
    if (!user || user.status !== 'active') return undefined;
    const primary = this.memberships.find(
      (m) => m.userId === userId && m.orgId === orgFixture.id && m.deactivatedAt === null
    );
    return primary ?? this.oldestNonDeactivatedMembership(userId);
  }

  createSession(token: string, userId: string, orgId: string): SessionRecord {
    const session: SessionRecord = {
      token,
      userId,
      orgId,
      revokedAt: null,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    this.sessions.set(token, session);
    return session;
  }

  revokeSession(token: string): void {
    const session = this.sessions.get(token);
    if (session && session.revokedAt === null) {
      session.revokedAt = this.nowIso();
    }
    this.eventBus.disconnectSession(token);
  }

  revokeOrgSessions(userId: string, orgId: string): void {
    const now = this.nowIso();
    for (const s of this.sessions.values()) {
      if (s.userId === userId && s.orgId === orgId && s.revokedAt === null) {
        s.revokedAt = now;
      }
    }
    this.eventBus.disconnectUser(userId, orgId);
  }

  revokeAllUserSessions(userId: string): void {
    const now = this.nowIso();
    for (const s of this.sessions.values()) {
      if (s.userId === userId && s.revokedAt === null) {
        s.revokedAt = now;
      }
    }
    this.eventBus.disconnectUser(userId);
  }

  createAuthToken(userId: string, kind: 'invite' | 'password_reset', token: string): AuthTokenRecord {
    const ttl = kind === 'invite' ? INVITE_TTL_MS : RESET_TTL_MS;
    const rec: AuthTokenRecord = {
      id: randomUuid(),
      userId,
      kind,
      token,
      consumedAt: null,
      expiresAt: Date.now() + ttl,
    };
    this.authTokens.push(rec);
    return rec;
  }

  attemptInviteResend(
    userId: string,
    now = Date.now()
  ): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const entry = this.inviteResendWindows.get(userId);
    if (entry && now < entry.windowStart + INVITE_RESEND_WINDOW_MS) {
      if (entry.count >= INVITE_RESEND_LIMIT) {
        const remainingMs = entry.windowStart + INVITE_RESEND_WINDOW_MS - now;
        const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
        return { ok: false, retryAfterSeconds };
      }
      entry.count += 1;
      return { ok: true };
    }
    this.inviteResendWindows.set(userId, { windowStart: now, count: 1 });
    return { ok: true };
  }

  audit(
    orgId: string,
    action: string,
    objectType: string,
    objectId: string,
    metadata?: Record<string, unknown>,
    actorId?: string
  ): void {
    this.auditLogs.push({
      id: randomUuid(),
      seq: this.nextSeq(),
      orgId,
      ...(actorId !== undefined ? { actorId } : {}),
      action,
      objectType,
      objectId,
      createdAt: this.nowIso(),
      ...(metadata ? { metadata } : {}),
    });
  }

  private orgAuditLogs(orgId: string): AuditRecord[] {
    return this.auditLogs
      .filter((row) => row.orgId === orgId)
      .sort((a, b) => (a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1) : a.seq - b.seq));
  }

  contractFixtures(): ContractFixturesApi {
    return {
      createOrg: async (name = 'Contract Org') => {
        const id = randomUuid();
        this.orgs.set(id, { id, name });
        return id;
      },
      createUser: async (opts = {}) => {
        const orgId = opts.orgId ?? (await this.contractFixtures().createOrg());
        const userId = randomUuid();
        const email = `user-${randomUuid().replaceAll('-', '')}@contract.test`;
        const normalized = normalizeEmail(email);
        const status = (opts.status ?? 'active') as MembershipStatus;
        const role = (opts.role ?? 'member') as OrgRole;
        const now = this.nowIso();

        this.users.set(userId, {
          id: userId,
          email,
          emailNormalized: normalized,
          displayName: 'Contract User',
          status,
          password: status === 'invited' ? null : CONTRACT_PASSWORD,
          acceptAnyNonEmptyPassword: false,
        });
        this.userIdsByEmail.set(normalized, userId);
        this.memberships.push({
          id: randomUuid(),
          orgId,
          userId,
          role,
          managerId: null,
          deactivatedAt: null,
          createdAt: now,
          updatedAt: now,
          createdSeq: this.nextSeq(),
        });

        return { userId, orgId, email, password: CONTRACT_PASSWORD };
      },
      setMembership: async (orgId, userId, change) => {
        const membership = this.findMembership(orgId, userId);
        if (!membership) return;
        if (change.deactivated !== undefined) {
          membership.deactivatedAt = change.deactivated ? this.nowIso() : null;
        }
        if (change.managerId !== undefined) {
          membership.managerId = change.managerId;
        }
        membership.updatedAt = this.nowIso();
      },
      addMembership: async (orgId, userId, role) => {
        const now = this.nowIso();
        this.memberships.push({
          id: randomUuid(),
          orgId,
          userId,
          role: role as OrgRole,
          managerId: null,
          deactivatedAt: null,
          createdAt: now,
          updatedAt: now,
          createdSeq: this.nextSeq(),
        });
      },
      setAuthToken: async (userId, kind, token) => {
        if (kind === 'invite') {
          this.authTokens = this.authTokens.filter((t) => !(t.userId === userId && t.kind === 'invite'));
        }
        this.createAuthToken(userId, kind, token);
      },
      addPendingOutgoingContact: async (orgId, userId, email) => {
        const trimmed = email.trim();
        const normalized = normalizeEmail(trimmed);
        if (!isValidEmail(normalized)) return;
        const now = this.nowIso();
        this.externalContacts.push({
          id: randomUuid(),
          orgId,
          userId,
          contactUserId: null,
          contactOrgId: null,
          contactEmail: trimmed,
          contactEmailNormalized: normalized,
          direction: 'outgoing',
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        });
      },
      auditActions: async (orgId) => this.orgAuditLogs(orgId).map((row) => row.action),
      // The server stores no object id where the demo records the nil UUID.
      auditRows: async (orgId) =>
        this.orgAuditLogs(orgId).map(({ action, objectType, objectId }) => ({
          action,
          objectType,
          objectId: objectId === '00000000-0000-0000-0000-000000000000' ? null : objectId,
        })),
      contactRowCount: async (userId) => {
        return this.externalContacts.filter((row) => row.userId === userId).length;
      },
      setContactStatus: async (orgId, userId, contactUserId, status) => {
        for (const row of this.externalContacts) {
          if (row.orgId === orgId && row.userId === userId && row.contactUserId === contactUserId) row.status = status;
        }
      },
      conversationArchive: async (conversationId) => {
        const conv = this.chat.conversations.get(conversationId);
        if (!conv) throw new Error(`no conversation ${conversationId}`);
        return { archivedAt: conv.archivedAt, archivedBy: conv.archivedBy };
      },
      conversationDissolve: async (conversationId) => {
        const conv = this.chat.conversations.get(conversationId);
        if (!conv) throw new Error(`no conversation ${conversationId}`);
        return { dissolvedAt: conv.dissolvedAt, dissolvedBy: conv.dissolvedBy };
      },
      advanceScheduledJobs: async (body) => runScheduledJobs(this, body),
    };
  }
}
