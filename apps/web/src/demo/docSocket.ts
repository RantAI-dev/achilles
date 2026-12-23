// The demo door's document socket, `/v1/crdt/{assetId}/ws` in process (docs/realtime.md, "Document
// socket"). Loads yjs, the room and the rules of the document's kind only after a socket receives HELLO.
import { randomUuid } from '../lib/randomUuid';
import { documentRulesOf } from './docKinds';
import type { DemoRoom, RoomPeer } from './docRoom';
import {
  type DemoDocRole,
  docRoleFor,
  MAX_DOC_SOCKETS_PER_USER,
} from './docSockets';
import { isPlainObject } from './handlers/chatShared';
import { hasDuplicateTopLevelKey } from './jsonKeys';
import { createContractSocketClass, type ContractSocketOptions, hasForbiddenQueryParam, resolveSocketOrigin } from './socket';
import type { DemoStore } from './store';

/** The part that brings yjs and the room; the socket imports it lazily. */
export type DocRoomModule = typeof import('./docRoom');

export interface DemoDocSocketOptions {
  /** Time for the auth frame. 10 seconds, as the server. */
  authTimeoutMs?: number;
  /** Time for the HELLO after the auth frame. 10 seconds, as the server. */
  helloTimeoutMs?: number;
  /** Stands in for the import of the room, so a test can hold it back or make it fail. */
  loadRoom?: () => Promise<DocRoomModule>;
}

const DOC_SOCKET_PATH = /^\/v1\/crdt\/([^/]+)\/ws$/;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const MAX_AUTH_BYTES = 4096;
const MAX_FRAME_BYTES = 1024 * 1024;
const TAG_HELLO = 0x01;
const TAG_ERROR = 0x06;
const CLOSE_INVALID = 4400;
const CLOSE_UNAUTHENTICATED = 4401;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_TIMEOUT = 4408;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_UNAVAILABLE = 1013;
const CLOSE_RATE_LIMITED = 4429;

const utf8Encoder = new TextEncoder();

type EventListenerFn = (event: unknown) => void;
type Listener = EventListenerFn | { handleEvent(event: unknown): void };
interface ListenerEntry {
  listener: Listener;
  fn: EventListenerFn;
  once: boolean;
}
type OutboxItem = { kind: 'message'; data: ArrayBuffer } | { kind: 'close'; code: number };

function parseAssetId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl, 'http://demo.invalid');
    const match = DOC_SOCKET_PATH.exec(parsed.pathname);
    if (!match) return null;
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function encodeErrorFrame(code: string): Uint8Array {
  const payload = utf8Encoder.encode(JSON.stringify({ code }));
  const out = new Uint8Array(1 + payload.length);
  out[0] = TAG_ERROR;
  out.set(payload, 1);
  return out;
}

function toIncomingBytes(data: ArrayBufferLike | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  return new Uint8Array(data).slice();
}

export function createDemoDocSocketClass(store: DemoStore, options: DemoDocSocketOptions = {}): typeof WebSocket {
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const loadRoom = options.loadRoom ?? (() => import('./docRoom'));

  class DemoDocSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    binaryType = 'arraybuffer';
    readyState = 0;

    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    private readonly listeners = new Map<string, ListenerEntry[]>();
    private readonly outbox: OutboxItem[] = [];
    private readonly connId = randomUuid();
    private readonly assetId: string | null;
    private readonly socketOrigin: string | null;
    private readonly untrack: () => void;

    private flushScheduled = false;
    private deliveredClose = false;
    private closed = false;
    private cleaned = false;
    private registered = false;

    private stage: 'auth' | 'hello' | 'loading' | 'joined' = 'auth';
    private openTimer: ReturnType<typeof setTimeout> | null = null;
    private authTimer: ReturnType<typeof setTimeout> | null = null;
    private helloTimer: ReturnType<typeof setTimeout> | null = null;

    private userId = '';
    private orgId = '';
    private displayName = '';
    private sessionToken: string | null = null;
    private browserEpoch: number | null = null;
    private role: DemoDocRole | null = null;
    private generation: number | null = null;
    private room: DemoRoom | null = null;
    private pending: (string | Uint8Array)[] = [];

    private readonly peer: RoomPeer;

    constructor(url: string, opts?: ContractSocketOptions) {
      this.url = url;
      const originRes = resolveSocketOrigin(opts);
      const badQuery = hasForbiddenQueryParam(url);
      this.socketOrigin = originRes.ok ? originRes.origin : null;
      this.assetId = parseAssetId(url);
      this.untrack = store.docVersions.sockets.trackSocket(() => this.closePlain(1001));

      const self = this;
      this.peer = {
        connId: this.connId,
        get userId() { return self.userId; },
        get orgId() { return self.orgId; },
        get displayName() { return self.displayName; },
        get assetId() { return self.assetId ?? ''; },
        get sessionToken() { return self.sessionToken; },
        get browserEpoch() { return self.browserEpoch; },
        get role() { return self.role; },
        get generation() { return self.generation; },
        isOpen: () => !self.closed,
        refuse: (code, error) => self.refuse(code, error),
        closePlain: (code) => self.closePlain(code),
        lowerRole: (role) => {
          self.role = role;
          self.room?.lowerRole(self.peer, role);
        },
        sendFrame: (bytes) => self.sendBytes(bytes),
        setJoined: (role, generation) => {
          self.role = role;
          self.generation = generation;
          self.stage = 'joined';
        },
      };

      this.openTimer = setTimeout(() => {
        this.openTimer = null;
        if (this.closed) return;
        if (badQuery || !originRes.ok || this.assetId === null) {
          this.closed = true;
          this.readyState = 3;
          this.cleanup();
          this.dispatch('error', { type: 'error' });
          this.deliveredClose = true;
          this.dispatch('close', { type: 'close', code: 1006, reason: '', wasClean: false });
          return;
        }
        this.readyState = 1;
        this.authTimer = setTimeout(() => {
          this.authTimer = null;
          if (this.stage === 'auth' && !this.closed) {
            this.refuse(CLOSE_TIMEOUT, 'timeout');
          }
        }, authTimeoutMs);
        this.dispatch('open', { type: 'open' });
      }, 0);
    }

    addEventListener(
      type: string,
      listener: Listener | null,
      options?: boolean | { once?: boolean },
    ): void {
      if (!listener) return;
      const fn: EventListenerFn = typeof listener === 'function' ? listener : (ev) => listener.handleEvent(ev);
      const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
      const list = this.listeners.get(type) ?? [];
      list.push({ listener, fn, once });
      this.listeners.set(type, list);
    }

    removeEventListener(
      type: string,
      listener: Listener | null,
    ): void {
      if (!listener) return;
      const list = this.listeners.get(type);
      if (!list) return;
      this.listeners.set(type, list.filter((entry) => entry.listener !== listener));
    }

    send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
      if (this.closed || this.readyState !== 1) return;
      if (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        this.refuse(this.stage === 'auth' ? CLOSE_UNAUTHENTICATED : CLOSE_INVALID, this.stage === 'auth' ? 'unauthenticated' : 'invalid_request');
        return;
      }
      const copy = typeof data === 'string' ? data : toIncomingBytes(data);
      if (this.stage === 'auth') {
        this.handleAuth(copy);
        return;
      }
      if (this.stage === 'hello') {
        this.handlePreLoad(copy);
        return;
      }
      if (this.stage === 'loading') {
        this.pending.push(copy);
        return;
      }
      this.handleJoinedFrame(copy);
    }

    close(code = 1000): void {
      this.closePlain(code);
    }

    private handleAuth(data: string | Uint8Array): void {
      if (this.authTimer !== null) {
        clearTimeout(this.authTimer);
        this.authTimer = null;
      }
      if (typeof data !== 'string') {
        this.refuse(CLOSE_UNAUTHENTICATED, 'unauthenticated');
        return;
      }
      if (utf8Encoder.encode(data).length > MAX_AUTH_BYTES) {
        this.closePlain(CLOSE_TOO_LARGE);
        return;
      }
      let frame: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(data);
        if (!isPlainObject(parsed) || hasDuplicateTopLevelKey(data)) {
          this.refuse(CLOSE_UNAUTHENTICATED, 'unauthenticated');
          return;
        }
        frame = parsed;
      } catch {
        this.refuse(CLOSE_UNAUTHENTICATED, 'unauthenticated');
        return;
      }
      if (frame.type !== 'auth' || typeof frame.ticket !== 'string') {
        this.refuse(CLOSE_UNAUTHENTICATED, 'unauthenticated');
        return;
      }
      const ticket = store.chat.redeemWsTicket(frame.ticket);
      if (
        !ticket ||
        ticket.assetId !== this.assetId ||
        ticket.origin !== this.socketOrigin ||
        !store.docVersions.sockets.isSessionActive(store, ticket)
      ) {
        this.refuse(CLOSE_UNAUTHENTICATED, 'unauthenticated');
        return;
      }
      if (store.docVersions.sockets.countForUser(ticket.userId) >= MAX_DOC_SOCKETS_PER_USER) {
        this.refuse(CLOSE_RATE_LIMITED, 'rate_limited');
        return;
      }
      const role = docRoleFor(store, ticket.orgId, ticket.userId, this.assetId!);
      if (role === null) {
        this.refuse(CLOSE_FORBIDDEN, 'permission_denied');
        return;
      }
      this.userId = ticket.userId;
      this.orgId = ticket.orgId;
      this.sessionToken = ticket.sessionToken;
      this.browserEpoch = ticket.browserEpoch;
      this.displayName = store.users.get(ticket.userId)?.displayName ?? '';
      this.stage = 'hello';
      this.registered = true;
      store.docVersions.sockets.add(this.peer);
      this.helloTimer = setTimeout(() => {
        this.helloTimer = null;
        if (this.stage === 'hello' && !this.closed) {
          this.refuse(CLOSE_TIMEOUT, 'timeout');
        }
      }, helloTimeoutMs);
    }

    private handlePreLoad(data: string | Uint8Array): void {
      if (this.helloTimer !== null) {
        clearTimeout(this.helloTimer);
        this.helloTimer = null;
      }
      if (this.closeIfTooLarge(data)) return;
      if (typeof data === 'string' || data.length === 0 || data[0] !== TAG_HELLO) {
        this.refuse(CLOSE_INVALID, 'invalid_request');
        return;
      }
      this.stage = 'loading';
      this.pending.push(data);
      this.startLoading();
    }

    private startLoading(): void {
      void loadRoom()
        .then(async (mod) => {
          // A purged asset has closed the socket already.
          const rules = await documentRulesOf(store.workspace.assets.get(this.assetId!)?.kind ?? '');
          if (this.closed) return;
          const room = mod.getOrOpenDemoRoom(store, this.assetId!, rules);
          this.room = room;
          const queued = this.pending;
          this.pending = [];
          const hello = queued.shift();
          if (!hello || typeof hello === 'string' || !room.join(this.peer, hello)) return;
          for (const frame of queued) {
            if (this.closed) return;
            this.handleJoinedFrame(frame);
          }
        })
        .catch(() => {
          if (!this.closed) this.closePlain(CLOSE_UNAVAILABLE);
        });
    }

    private closeIfTooLarge(data: string | Uint8Array): boolean {
      if (typeof data === 'string' || data.length <= MAX_FRAME_BYTES) return false;
      this.closePlain(CLOSE_TOO_LARGE);
      return true;
    }

    /** Also for what waited while the room loaded, so a frame is judged at its turn. */
    private handleJoinedFrame(data: string | Uint8Array): void {
      if (this.closeIfTooLarge(data)) return;
      if (typeof data === 'string') {
        this.refuse(CLOSE_INVALID, 'invalid_request');
        return;
      }
      this.room?.handleFrame(this.peer, data);
    }

    private sendBytes(bytes: Uint8Array): void {
      if (this.closed) return;
      this.enqueue({ kind: 'message', data: bytes.slice().buffer });
    }

    private refuse(code: number, error: string): void {
      if (this.closed) return;
      if (code === CLOSE_INVALID && this.userId && this.assetId) {
        store.docVersions.sockets.recordStrike(this.userId, this.assetId);
      }
      this.enqueue({ kind: 'message', data: encodeErrorFrame(error).slice().buffer });
      this.closed = true;
      this.readyState = 3;
      this.cleanup();
      this.enqueue({ kind: 'close', code });
    }

    private closePlain(code: number): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.cleanup();
      this.enqueue({ kind: 'close', code });
    }

    private cleanup(): void {
      if (this.cleaned) return;
      this.cleaned = true;
      if (this.openTimer !== null) {
        clearTimeout(this.openTimer);
        this.openTimer = null;
      }
      if (this.authTimer !== null) {
        clearTimeout(this.authTimer);
        this.authTimer = null;
      }
      if (this.helloTimer !== null) {
        clearTimeout(this.helloTimer);
        this.helloTimer = null;
      }
      this.pending = [];
      this.untrack();
      if (this.registered) {
        this.registered = false;
        store.docVersions.sockets.remove(this.peer);
      }
      if (this.room) {
        const room = this.room;
        this.room = null;
        room.leave(this.peer);
      }
    }

    private enqueue(item: OutboxItem): void {
      if (this.deliveredClose) return;
      this.outbox.push(item);
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        queueMicrotask(() => this.flush());
      }
    }

    private flush(): void {
      this.flushScheduled = false;
      while (this.outbox.length > 0) {
        const item = this.outbox.shift()!;
        if (this.deliveredClose) return;
        if (item.kind === 'message') {
          this.dispatch('message', { type: 'message', data: item.data });
        } else {
          this.deliveredClose = true;
          this.outbox.length = 0;
          this.dispatch('close', { type: 'close', code: item.code, reason: '', wasClean: true });
          return;
        }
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
      if (propHandler) propHandler(event);
      const list = this.listeners.get(type);
      if (!list || list.length === 0) return;
      const snapshot = [...list];
      this.listeners.set(type, list.filter((entry) => !entry.once));
      for (const entry of snapshot) entry.fn(event);
    }
  }

  return DemoDocSocket as unknown as typeof WebSocket;
}

/** The demo's one socket class: a document path gets the document socket, any other `/v1/ws`'s. */
export function createDemoSocketClass(store: DemoStore, options: DemoDocSocketOptions = {}): typeof WebSocket {
  const Gateway = createContractSocketClass(store) as unknown as new (url: string, opts?: ContractSocketOptions) => WebSocket;
  const Document = createDemoDocSocketClass(store, options) as unknown as typeof Gateway;
  const pick = function (url: string, opts?: ContractSocketOptions): WebSocket {
    const path = new URL(url, 'http://demo.invalid').pathname;
    return DOC_SOCKET_PATH.test(path) ? new Document(url, opts) : new Gateway(url, opts);
  };
  return pick as unknown as typeof WebSocket;
}
