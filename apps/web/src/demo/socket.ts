import { ERROR_CODES, type ErrorCode } from '../api/error-codes.gen';
import type { PresenceStatus, ServerFrame } from './eventBus';
import { parseUuid } from './http';
import { hasDuplicateTopLevelKey } from './jsonKeys';
import type { DemoStore, OrgRole } from './store';
import { randomUuid } from '../lib/randomUuid';

const MAX_TEXT_BYTES = 16 * 1024;
const MAX_WATCHED_USERS = 100;
const MAX_SOCKETS_PER_USER = 10;
const DEFAULT_AUTH_TIMEOUT_MS = 5000;

const CLOSE_INVALID = 4400;
const CLOSE_UNAUTHENTICATED = 4401;
const CLOSE_RATE_LIMITED = 4429;
const CLOSE_TOO_LARGE = 1009;

const utf8Encoder = new TextEncoder();

export interface ContractSocketOptions {
  headers?: Record<string, string>;
}

export interface ContractSocketFactoryOptions {
  authTimeoutMs?: number;
}

type EventListenerFn = (event: unknown) => void;

interface ListenerEntry {
  fn: EventListenerFn;
  once: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasForbiddenQueryParam(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, 'http://demo.invalid');
    return parsed.searchParams.has('ticket') || parsed.searchParams.has('token');
  } catch {
    return true;
  }
}

export function resolveSocketOrigin(
  opts?: ContractSocketOptions
): { ok: true; origin: string | null } | { ok: false } {
  if (!opts || opts.headers === undefined) {
    return { ok: true, origin: null };
  }
  const headers = new Headers(opts.headers);
  const raw = headers.get('origin');
  if (raw === null || raw.includes(',')) return { ok: false };
  const lower = raw.trim().toLowerCase();
  if (lower === '' || lower === 'null') return { ok: false };
  return { ok: true, origin: lower };
}

function computeVisibleUsers(
  store: DemoStore,
  viewerOrgId: string,
  viewerUserId: string,
  viewerRole: OrgRole,
  targets: readonly string[]
): Set<string> {
  const visible = new Set<string>();
  const targetSet = new Set(targets);
  if (targetSet.has(viewerUserId)) {
    visible.add(viewerUserId);
  }
  if (viewerRole === 'guest') {
    return visible;
  }
  for (const m of store.memberships) {
    if (m.orgId !== viewerOrgId || !targetSet.has(m.userId) || m.deactivatedAt !== null) continue;
    const u = store.users.get(m.userId);
    if (u && u.status === 'active') {
      visible.add(m.userId);
    }
  }
  for (const c of store.externalContacts) {
    if (
      c.orgId === viewerOrgId &&
      c.userId === viewerUserId &&
      c.status === 'accepted' &&
      c.contactUserId !== null &&
      c.contactOrgId !== null &&
      targetSet.has(c.contactUserId)
    ) {
      const peerMem = store.findMembership(c.contactOrgId, c.contactUserId);
      const peerUser = store.users.get(c.contactUserId);
      if (peerMem && peerMem.deactivatedAt === null && peerUser && peerUser.status === 'active') {
        visible.add(c.contactUserId);
      }
    }
  }
  return visible;
}

export function createContractSocketClass(
  store: DemoStore,
  factoryOpts: ContractSocketFactoryOptions = {}
): typeof WebSocket {
  const authTimeoutMs = factoryOpts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;

  class ContractSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    readyState = 0;

    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    private readonly listeners = new Map<string, ListenerEntry[]>();
    private readonly requestId = randomUuid();
    private readonly socketOrigin: string | null;

    private openTimer: ReturnType<typeof setTimeout> | null = null;
    private authTimer: ReturnType<typeof setTimeout> | null = null;
    private authenticated = false;
    private socketId: number | null = null;
    private unsubUser: (() => void) | null = null;
    private presenceUnsubs: Array<() => void> = [];
    private authContext: { userId: string; orgId: string; role: OrgRole } | null = null;

    constructor(url: string, opts?: ContractSocketOptions) {
      this.url = url;
      const originRes = resolveSocketOrigin(opts);
      const badQuery = hasForbiddenQueryParam(url);
      this.socketOrigin = originRes.ok ? originRes.origin : null;

      this.openTimer = setTimeout(() => {
        this.openTimer = null;
        if (this.readyState !== 0) return;

        if (badQuery || !originRes.ok) {
          this.readyState = 3;
          this.dispatch('error', { type: 'error' });
          this.dispatch('close', { type: 'close', code: 1006, reason: '', wasClean: false });
          return;
        }

        this.readyState = 1;
        this.authTimer = setTimeout(() => {
          this.authTimer = null;
          if (!this.authenticated && this.readyState === 1) {
            this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
          }
        }, authTimeoutMs);
        this.dispatch('open', { type: 'open' });
      }, 0);
    }

    addEventListener(
      type: string,
      listener: EventListenerFn | { handleEvent(event: unknown): void } | null,
      options?: boolean | { once?: boolean }
    ): void {
      if (!listener) return;
      const fn: EventListenerFn =
        typeof listener === 'function' ? listener : (ev) => listener.handleEvent(ev);
      const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
      const list = this.listeners.get(type) ?? [];
      list.push({ fn, once });
      this.listeners.set(type, list);
    }

    removeEventListener(
      type: string,
      listener: EventListenerFn | { handleEvent(event: unknown): void } | null
    ): void {
      if (!listener) return;
      const list = this.listeners.get(type);
      if (!list) return;
      this.listeners.set(
        type,
        list.filter((entry) => entry.fn !== listener)
      );
    }

    send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
      if (this.readyState !== 1) return;

      if (typeof data !== 'string') {
        if (!this.authenticated) {
          this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
        } else {
          this.closeWithError('invalid_request', CLOSE_INVALID);
        }
        return;
      }

      if (utf8Encoder.encode(data).length > MAX_TEXT_BYTES) {
        this.closeWithError('payload_too_large', CLOSE_TOO_LARGE);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
        if (!isPlainObject(parsed) || hasDuplicateTopLevelKey(data)) {
          this.handleBadFrame();
          return;
        }
      } catch {
        this.handleBadFrame();
        return;
      }

      if (!this.authenticated) {
        this.handleAuthFrame(parsed);
        return;
      }
      this.handleReadyFrame(parsed);
    }

    close(code = 1000, reason = ''): void {
      if (this.readyState === 2 || this.readyState === 3) return;
      this.cleanup();
      this.readyState = 3;
      queueMicrotask(() => {
        this.dispatch('close', { type: 'close', code, reason, wasClean: true });
      });
    }

    private handleBadFrame(): void {
      if (!this.authenticated) {
        this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
      } else {
        this.closeWithError('invalid_request', CLOSE_INVALID);
      }
    }

    private handleAuthFrame(frame: Record<string, unknown>): void {
      const keys = Object.keys(frame);
      if (
        keys.length !== 2 ||
        frame.type !== 'auth' ||
        typeof frame.ticket !== 'string'
      ) {
        this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
        return;
      }

      if (this.authTimer !== null) {
        clearTimeout(this.authTimer);
        this.authTimer = null;
      }

      const ticket = store.chat.redeemWsTicket(frame.ticket);
      if (!ticket || ticket.assetId !== null) {
        this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
        return;
      }
      if (this.socketOrigin !== null && ticket.origin !== null && this.socketOrigin !== ticket.origin) {
        this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
        return;
      }

      if (ticket.sessionToken !== null) {
        const session = store.sessions.get(ticket.sessionToken);
        if (!session || session.revokedAt !== null || session.expiresAt <= Date.now()) {
          this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
          return;
        }
      }

      const user = store.users.get(ticket.userId);
      const membership = store.findMembership(ticket.orgId, ticket.userId);
      if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
        this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
        return;
      }

      if (store.eventBus.countUserSockets(ticket.userId) >= MAX_SOCKETS_PER_USER) {
        this.closeWithError('rate_limited', CLOSE_RATE_LIMITED);
        return;
      }

      this.authenticated = true;
      this.authContext = {
        userId: ticket.userId,
        orgId: ticket.orgId,
        role: membership.role,
      };
      this.unsubUser = store.eventBus.subscribeUser(ticket.orgId, ticket.userId, (outFrame) => {
        if (this.readyState === 1) {
          this.emitFrame(outFrame);
        }
      });
      this.socketId = store.eventBus.registerSocket(
        ticket.orgId,
        ticket.userId,
        ticket.sessionToken,
        () => {
          if (this.readyState === 1) {
            this.closeWithError('unauthenticated', CLOSE_UNAUTHENTICATED);
          }
        }
      );

      queueMicrotask(() => {
        if (this.readyState === 1) {
          this.emitFrame({ type: 'ready', userId: ticket.userId, orgId: ticket.orgId });
        }
      });
    }

    private handleReadyFrame(frame: Record<string, unknown>): void {
      const keys = Object.keys(frame);
      if (frame.type === 'ping') {
        if (keys.length !== 1) {
          this.closeWithError('invalid_request', CLOSE_INVALID);
          return;
        }
        queueMicrotask(() => {
          if (this.readyState === 1) {
            this.emitFrame({ type: 'pong' });
          }
        });
        return;
      }

      if (frame.type === 'presence.watch') {
        if (
          keys.length !== 2 ||
          !Array.isArray(frame.userIds) ||
          frame.userIds.some((id) => typeof id !== 'string')
        ) {
          this.closeWithError('invalid_request', CLOSE_INVALID);
          return;
        }

        const seen = new Set<string>();
        const ordered: string[] = [];
        for (const rawId of frame.userIds as string[]) {
          const parsed = parseUuid(rawId);
          if (!parsed) {
            this.closeWithError('invalid_request', CLOSE_INVALID);
            return;
          }
          if (!seen.has(parsed)) {
            if (ordered.length >= MAX_WATCHED_USERS) {
              this.closeWithError('invalid_request', CLOSE_INVALID);
              return;
            }
            seen.add(parsed);
            ordered.push(parsed);
          }
        }

        for (const unsub of this.presenceUnsubs) unsub();
        this.presenceUnsubs = [];

        const ctx = this.authContext!;
        const visibleSet = computeVisibleUsers(store, ctx.orgId, ctx.userId, ctx.role, ordered);
        const visibleOrdered = ordered.filter((id) => visibleSet.has(id));
        const snapshotUsers: Array<{ userId: string; status: PresenceStatus }> = [];

        for (const uid of visibleOrdered) {
          const initial = store.eventBus.presenceOf(uid);
          snapshotUsers.push({ userId: uid, status: initial });
          let lastStatus = initial;
          const unsub = store.eventBus.subscribePresence(uid, (_id, status) => {
            if (this.readyState !== 1 || status === lastStatus) return;
            lastStatus = status;
            this.emitFrame({ type: 'presence.changed', userId: uid, status });
          });
          this.presenceUnsubs.push(unsub);
        }

        queueMicrotask(() => {
          if (this.readyState === 1) {
            this.emitFrame({ type: 'presence.snapshot', users: snapshotUsers });
          }
        });
        return;
      }

      this.closeWithError('invalid_request', CLOSE_INVALID);
    }

    private closeWithError(code: ErrorCode, closeCode: number): void {
      if (this.readyState === 2 || this.readyState === 3) return;
      this.cleanup();
      this.readyState = 3;
      const message = ERROR_CODES[code].message;
      const errFrame: ServerFrame = {
        type: 'error',
        error: { code, message, requestId: this.requestId },
      };
      queueMicrotask(() => {
        this.dispatch('message', { type: 'message', data: JSON.stringify(errFrame) });
        this.dispatch('close', { type: 'close', code: closeCode, reason: message, wasClean: true });
      });
    }

    private emitFrame(frame: ServerFrame): void {
      this.dispatch('message', { type: 'message', data: JSON.stringify(frame) });
    }

    private cleanup(): void {
      if (this.openTimer !== null) {
        clearTimeout(this.openTimer);
        this.openTimer = null;
      }
      if (this.authTimer !== null) {
        clearTimeout(this.authTimer);
        this.authTimer = null;
      }
      if (this.unsubUser) {
        this.unsubUser();
        this.unsubUser = null;
      }
      for (const unsub of this.presenceUnsubs) {
        unsub();
      }
      this.presenceUnsubs = [];
      if (this.socketId !== null) {
        const id = this.socketId;
        this.socketId = null;
        store.eventBus.unregisterSocket(id);
      }
    }

    private dispatch(type: string, event: unknown): void {
      const propHandler =
        type === 'open'
          ? this.onopen
          : type === 'message'
            ? this.onmessage
            : type === 'close'
              ? this.onclose
              : type === 'error'
                ? this.onerror
                : null;
      if (propHandler) {
        propHandler(event);
      }
      const list = this.listeners.get(type);
      if (!list || list.length === 0) return;
      const snapshot = [...list];
      const remaining = list.filter((entry) => !entry.once);
      this.listeners.set(type, remaining);
      for (const entry of snapshot) {
        entry.fn(event);
      }
    }
  }

  return ContractSocket as unknown as typeof WebSocket;
}
