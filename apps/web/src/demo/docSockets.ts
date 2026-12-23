// Tracks the demo door's open document sockets, rooms, per-person socket limits and strike bans.
// Contains no yjs or codec imports so the app shell stays light.
import type { BrowserSessionState } from './browserSession';
import { memberCaller } from './docCommentsAccess';
import { hasDocument } from './docKinds';
import type { DemoStore } from './store';
import { assetAccess, canViewAsset } from './workspaceAccess';

export type DemoDocRole = 'viewer' | 'commenter' | 'editor';
export type DemoCommentChange = 'created' | 'updated' | 'deleted';

export const MAX_DOC_SOCKETS_PER_USER = 32;
export const STRIKE_LIMIT = 3;
export const STRIKE_WINDOW_MS = 5 * 60_000;

export const ROLE_RANK: Record<DemoDocRole, number> = { viewer: 0, commenter: 1, editor: 2 };

/** What a ticket or a member holds of the session that made it. */
export interface DemoSessionHeld {
  readonly userId: string;
  readonly orgId: string;
  readonly sessionToken: string | null;
  /** The browser session's epoch, or null for a cookie session. */
  readonly browserEpoch: number | null;
}

export interface DemoDocMember extends DemoSessionHeld {
  readonly assetId: string;
  readonly role: DemoDocRole | null;
  readonly generation: number | null;
  isOpen(): boolean;
  refuse(code: number, error: string): void;
  closePlain(code: number): void;
  lowerRole(role: DemoDocRole): void;
}

export interface DemoDocRoomHandle {
  readonly assetId: string;
  readonly generation: number;
  commentChanged(threadId: string, change: DemoCommentChange): void;
  /** Ends the room: `conflict` after a restore, `state_refetch` when the same generation got another state. */
  closeEveryone(why: 'conflict' | 'state_refetch'): void;
  drop(): void;
}

interface StrikeEntry {
  timestamps: number[];
  bannedUntil: number;
}

/**
 * The document socket role of `userId` in `orgId` on `assetId`, or null when they have no access.
 * Mirrors `openDocument` in `docVersionsRoutes.ts`: editor means `canRename`, so an owner in a
 * view-only Space is a viewer.
 */
export function docRoleFor(store: DemoStore, orgId: string, userId: string, assetId: string): DemoDocRole | null {
  const caller = memberCaller(store, orgId, userId);
  if (!caller) return null;
  const asset = store.workspace.assets.get(assetId);
  if (!asset || !hasDocument(asset.kind) || asset.trashedAt !== null || !canViewAsset(store, asset, caller)) {
    return null;
  }
  const access = assetAccess(store, asset, caller);
  if (access.canRename) return 'editor';
  if (access.role === 'commenter') return 'commenter';
  return 'viewer';
}

export class DocSockets {
  private readonly members = new Set<DemoDocMember>();
  private readonly openClosers = new Set<() => void>();
  private readonly rooms = new Map<string, DemoDocRoomHandle>();
  private readonly strikes = new Map<string, StrikeEntry>();
  browserSession: BrowserSessionState | null = null;

  get hasOpen(): boolean {
    return this.members.size > 0;
  }

  trackSocket(closePlain: () => void): () => void {
    this.openClosers.add(closePlain);
    return () => {
      this.openClosers.delete(closePlain);
    };
  }

  countForUser(userId: string): number {
    let count = 0;
    for (const member of this.members) {
      if (member.userId === userId) count += 1;
    }
    return count;
  }

  add(member: DemoDocMember): void {
    this.members.add(member);
  }

  remove(member: DemoDocMember): void {
    this.members.delete(member);
  }

  roomOf(assetId: string): DemoDocRoomHandle | undefined {
    return this.rooms.get(assetId);
  }

  setRoom(assetId: string, room: DemoDocRoomHandle): void {
    this.rooms.set(assetId, room);
  }

  /** Removes `room` only if it is still the registered room for its asset. */
  clearRoom(assetId: string, room: DemoDocRoomHandle): void {
    if (this.rooms.get(assetId) === room) {
      this.rooms.delete(assetId);
    }
  }

  /** The stored state was replaced behind the room. Its next save would undo that, so its members read again. */
  stateReplaced(assetId: string): void {
    const room = this.rooms.get(assetId);
    this.rooms.delete(assetId);
    room?.closeEveryone('state_refetch');
  }

  dropAsset(assetId: string): void {
    const room = this.rooms.get(assetId);
    this.rooms.delete(assetId);
    room?.drop();
    for (const member of [...this.members]) {
      if (member.assetId === assetId && member.isOpen()) {
        member.closePlain(1001);
      }
    }
  }

  isSessionActive(store: DemoStore, held: DemoSessionHeld): boolean {
    if (held.sessionToken !== null) {
      const session = store.sessions.get(held.sessionToken);
      return session !== undefined && session.revokedAt === null && session.expiresAt > Date.now();
    }
    const browser = this.browserSession;
    return (
      browser !== null &&
      browser.enabled &&
      browser.epoch === held.browserEpoch &&
      browser.current !== null &&
      browser.current.userId === held.userId &&
      browser.current.orgId === held.orgId
    );
  }

  recordStrike(userId: string, assetId: string): void {
    const key = `${userId}:${assetId}`;
    const now = Date.now();
    const existing = this.strikes.get(key);
    const timestamps = (existing?.timestamps ?? []).filter((at) => now - at < STRIKE_WINDOW_MS);
    timestamps.push(now);
    let bannedUntil = existing?.bannedUntil ?? 0;
    if (timestamps.length >= STRIKE_LIMIT) {
      bannedUntil = now + STRIKE_WINDOW_MS;
      timestamps.length = 0;
    }
    this.strikes.set(key, { timestamps, bannedUntil });
  }

  isBanned(userId: string, assetId: string): boolean {
    const key = `${userId}:${assetId}`;
    const entry = this.strikes.get(key);
    if (!entry) return false;
    const now = Date.now();
    if (now < entry.bannedUntil) return true;
    const fresh = entry.timestamps.filter((at) => now - at < STRIKE_WINDOW_MS);
    if (fresh.length === 0) {
      this.strikes.delete(key);
      return false;
    }
    entry.timestamps = fresh;
    entry.bannedUntil = 0;
    return false;
  }

  commentChanged(assetId: string, threadId: string, change: DemoCommentChange): void {
    this.rooms.get(assetId)?.commentChanged(threadId, change);
  }

  recheck(store: DemoStore): void {
    // Close restored rooms together first so members do not see leave announcements for one another.
    for (const room of [...this.rooms.values()]) {
      const doc = store.docVersions.documents.get(room.assetId);
      if (!doc || doc.generation !== room.generation) {
        this.rooms.delete(room.assetId);
        room.closeEveryone('conflict');
      }
    }

    // Iterate a snapshot because refusing a member mutates `this.members` and announces its leave.
    for (const member of [...this.members]) {
      if (!member.isOpen()) continue;
      if (!this.isSessionActive(store, member)) {
        member.refuse(4401, 'unauthenticated');
        continue;
      }
      if (member.generation !== null) {
        const doc = store.docVersions.documents.get(member.assetId);
        if (!doc || doc.generation !== member.generation) {
          member.refuse(4409, 'conflict');
          continue;
        }
      }
      const currentRole = docRoleFor(store, member.orgId, member.userId, member.assetId);
      if (currentRole === null) {
        member.refuse(4403, 'permission_denied');
        continue;
      }
      if (member.role !== null) {
        if (member.role === 'editor' && currentRole !== 'editor') {
          member.refuse(4403, 'permission_denied');
        } else if (ROLE_RANK[currentRole] < ROLE_RANK[member.role]) {
          member.lowerRole(currentRole);
        }
      }
    }
  }

  closeAll(): void {
    const rooms = [...this.rooms.values()];
    this.rooms.clear();
    for (const room of rooms) {
      room.drop();
    }
    for (const close of [...this.openClosers]) {
      close();
    }
    this.openClosers.clear();
    this.members.clear();
    this.strikes.clear();
  }
}
