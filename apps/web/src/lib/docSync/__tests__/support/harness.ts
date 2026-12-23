// `DocSyncDeps` over the fake room: a manual clock, tabs with their own page and storage, and a wire
// that delivers one event at a time so promises settle between steps.
import { ApiError } from '../../../../api/errors';
import { createDocSession } from '../../session';
import { createDocSessions } from '../../sessions';
import type { DocSession, DocSocket, DocSyncDeps, UnsentText, UnsentTextStore } from '../../types';
import { createUnsentTextStore } from '../../unsentText';
import { ManualClock } from './clock';
import { FakeRoom, type RoomConnection } from './fakeRoom';
import { MemoryStorage } from './storage';

export const httpError = (status: number, code: string, retryAfterSeconds: number | null = null) =>
  new ApiError({ status, code, message: 'refused', retryAfterSeconds });

export class HarnessSocket implements DocSocket {
  onOpen: (() => void) | null = null;
  onMessage: ((data: ArrayBuffer) => void) | null = null;
  onClose: ((code: number) => void) | null = null;
  readonly conn: RoomConnection;
  private opened = false;
  private done = false;

  constructor(
    private readonly harness: Harness,
    readonly createdAt: number,
  ) {
    this.conn = harness.room.connect({
      message: (bytes) =>
        harness.wire.push(() => {
          // A browser hands over no message once the client closed.
          if (!this.done && !this.conn.closedByClient) this.onMessage?.(bytes.slice().buffer as ArrayBuffer);
        }),
      close: (code) => harness.wire.push(() => this.finish(code)),
    });
  }

  private finish(code: number): void {
    if (this.done) return;
    this.done = true;
    this.onClose?.(code);
  }

  /** The browser reports the connection as open. */
  open(): void {
    this.harness.wire.push(() => {
      if (this.done || this.opened) return;
      this.opened = true;
      this.onOpen?.();
    });
  }

  send(data: string | Uint8Array): void {
    if (!this.opened) throw new DOMException('not open yet', 'InvalidStateError');
    if (!this.conn.closedByClient) this.conn.receive(data);
  }

  close(): void {
    if (this.done || this.conn.closedByClient) return;
    this.conn.clientClosed();
    this.harness.wire.push(() => this.finish(1000));
  }
}

export interface Save {
  at: number;
  entry: UnsentText;
  stored: boolean;
}

export class Tab {
  userId: string;
  online = true;
  visible = true;
  random = 0.5;
  /** What `sessionAlive` answers; 'unknown' rejects. */
  alive: boolean | 'unknown' = true;
  /** New sockets stay connecting until `openSockets`. */
  holdOpen = false;
  readonly storage = new MemoryStorage();
  readonly sockets: HarnessSocket[] = [];
  readonly reads: { at: number; inTurn: boolean }[] = [];
  readonly tickets: { at: number; ticket: string | null }[] = [];
  readonly saves: Save[] = [];
  /** The order of the calls a join makes. */
  readonly calls: string[] = [];
  /** How often this tab told the others that a socket closed. */
  socketCloses = 0;
  readonly store: UnsentTextStore;
  readonly deps: DocSyncDeps;

  private stateFailures: { error: unknown; times: number }[] = [];
  private ticketFailures: { error: unknown; times: number }[] = [];
  private pageListeners = new Set<() => void>();
  readonly closeListeners = new Set<() => void>();
  private turn: Promise<unknown> = Promise.resolve();
  private inTurn = false;

  constructor(
    private readonly harness: Harness,
    userId: string,
  ) {
    this.userId = userId;
    // Made on first use, so the harness itself runs before the store is built.
    let made: UnsentTextStore | undefined;
    const inner = () => (made ??= createUnsentTextStore(this.storage));
    this.store = {
      save: (entry) => {
        const stored = inner().save(entry);
        this.saves.push({ at: harness.clock.now(), entry: structuredClone(entry), stored });
        return stored;
      },
      remove: (user, assetId) => inner().remove(user, assetId),
      list: (user) => inner().list(user),
      discard: (entry) => inner().discard(entry),
      removeOthers: (user) => inner().removeOthers(user),
    };
    this.deps = {
      readState: (_assetId, signal) => this.readState(signal),
      fetchTicket: (_assetId, signal) => this.fetchTicket(signal),
      sessionAlive: async () => {
        if (this.alive === 'unknown') throw httpError(0, 'unavailable');
        return this.alive;
      },
      openSocket: () => {
        this.calls.push('openSocket');
        const socket = new HarnessSocket(harness, harness.clock.now());
        this.sockets.push(socket);
        if (!this.holdOpen) socket.open();
        return socket;
      },
      stateTurn: <T>(read: () => Promise<T>): Promise<T> => {
        const run = this.turn.then(async () => {
          this.inTurn = true;
          try {
            return await read();
          } finally {
            this.inTurn = false;
          }
        });
        this.turn = run.catch(() => {});
        return run;
      },
      clock: harness.clock,
      random: () => this.random,
      page: {
        online: () => this.online,
        visible: () => this.visible,
        onChange: (run) => {
          this.pageListeners.add(run);
          return () => this.pageListeners.delete(run);
        },
      },
      peers: {
        socketClosed: () => {
          this.socketCloses += 1;
          for (const other of harness.tabs) {
            if (other !== this) for (const run of other.closeListeners) harness.wire.push(run);
          }
        },
        onSocketClosed: (run) => {
          this.closeListeners.add(run);
          return () => this.closeListeners.delete(run);
        },
      },
      unsentText: this.store,
    };
  }

  private async readState(signal: AbortSignal) {
    this.calls.push('readState');
    this.reads.push({ at: this.harness.clock.now(), inTurn: this.inTurn });
    signal.throwIfAborted();
    this.fail(this.stateFailures);
    const state = this.harness.room.stateFor(this.userId);
    if (!state) throw httpError(404, 'not_found');
    return state;
  }

  private async fetchTicket(signal: AbortSignal) {
    this.calls.push('fetchTicket');
    const record = { at: this.harness.clock.now(), ticket: null as string | null };
    this.tickets.push(record);
    signal.throwIfAborted();
    this.fail(this.ticketFailures);
    if (this.harness.room.role(this.userId) === null) throw httpError(404, 'not_found');
    record.ticket = this.harness.room.issueTicket(this.userId);
    return record.ticket;
  }

  private fail(queue: { error: unknown; times: number }[]): void {
    const head = queue[0];
    if (!head) return;
    head.times -= 1;
    if (head.times <= 0) queue.shift();
    throw head.error;
  }

  failState(error: unknown, times = 1): void {
    this.stateFailures.push({ error, times });
  }

  failTicket(error: unknown, times = 1): void {
    this.ticketFailures.push({ error, times });
  }

  clearFailures(): void {
    this.stateFailures = [];
    this.ticketFailures = [];
  }

  setOnline(online: boolean): void {
    this.online = online;
    for (const run of this.pageListeners) run();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    for (const run of this.pageListeners) run();
  }

  /** Lets the sockets held by `holdOpen` report that they opened. */
  openSockets(): void {
    this.holdOpen = false;
    for (const socket of this.sockets) socket.open();
  }

  /** The newest socket of this tab, as the room sees it. */
  conn(): RoomConnection {
    return this.sockets[this.sockets.length - 1].conn;
  }

  open(assetId = 'asset-1', title = 'Weekly plan'): DocSession {
    return createDocSession({ assetId, title, userId: this.userId, deps: this.deps });
  }

  sessions() {
    return createDocSessions(this.deps);
  }
}

export class Harness {
  readonly clock = new ManualClock();
  readonly room: FakeRoom;
  readonly wire: (() => void)[] = [];
  readonly tabs: Tab[] = [];

  constructor(options: { lines?: string[] } = {}) {
    this.room = new FakeRoom({ now: this.clock.now, lines: options.lines });
  }

  tab(userId = 'ada'): Tab {
    const tab = new Tab(this, userId);
    this.tabs.push(tab);
    return tab;
  }

  /** Lets pending promises run. It is a yield to the event loop, not a wait. */
  private yield(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /** Delivers one event of the wire, or runs one due timer; false when nothing was waiting. */
  async step(): Promise<boolean> {
    await this.yield();
    const event = this.wire.shift();
    if (event) {
      event();
      await this.yield();
      return true;
    }
    const ran = this.clock.runDue();
    await this.yield();
    return ran;
  }

  /** Runs everything that can happen without time passing. */
  async settle(): Promise<void> {
    let idle = 0;
    for (let steps = 0; idle < 3; steps += 1) {
      if (steps > 20_000) throw new Error('the client never comes to rest');
      idle = (await this.step()) ? 0 : idle + 1;
    }
  }

  /** Moves time forward, running every timer on the way at its own time. */
  async advance(ms: number): Promise<void> {
    const target = this.clock.time + ms;
    await this.settle();
    for (let timers = 0; this.clock.nextDue() <= target; timers += 1) {
      if (timers > 100_000) throw new Error('the client never stops setting timers');
      this.clock.time = Math.max(this.clock.time, this.clock.nextDue());
      await this.settle();
    }
    this.clock.time = target;
    await this.settle();
  }

  /** The tab sleeps: time passes and no timer runs until the next step. */
  sleep(ms: number): void {
    this.clock.time += ms;
  }
}

/** A session that has joined. */
export async function joined(h: Harness, tab: Tab = h.tab(), assetId?: string): Promise<DocSession> {
  const session = tab.open(assetId);
  await h.settle();
  const phase = session.getSnapshot().phase;
  if (phase !== 'live') throw new Error(`the session did not join: ${phase}`);
  return session;
}
