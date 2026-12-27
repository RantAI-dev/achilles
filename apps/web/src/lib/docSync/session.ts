// One document of one person, kept in step with the server.
import * as Y from 'yjs';
import { answerWithin } from './deadline';
import { classifyEnd } from './endOfSocket';
import { decodeServerFrame, encodeAuth, encodeHello, encodeUpdate } from './frames';
import { LimitState } from './limit';
import { NextStep } from './nextStep';
import { PresenceController } from './presence';
import { ReconnectBackoff } from './reconnect';
import { buildUnsentCopy, unsavedReader } from './recovery';
import { createRefusalHandlers, type SessionCore } from './refusals';
import { RestoreTracker } from './restore';
import { runEach } from './runEach';
import { applyServerBytes, canRead, fitsSocket, openState, type ReadState } from './serverBytes';
import { createSocketEndHandlers } from './sessionEnd';
import { SessionState } from './sessionState';
import { SnapshotStore } from './snapshot';
import {
  type DocOpenOptions,
  type DocRole,
  type DocSession,
  type DocSocket,
  type DocSyncDeps,
  type PeerAwareness,
  type RestoreOutcome,
} from './types';
import { UnsentSaver } from './unsentSaver';
import { FramePacer } from './updateQueue';

const TICKET_MAX_AGE_MS = 25_000;
const OPEN_TIMEOUT_MS = 20_000;
const SYNC_TIMEOUT_MS = 15_000;
const ACK_TIMEOUT_MS = 30_000;

/** A session and what only the list of sessions asks of it. */
export type TrackedDocSession = DocSession & {
  /** False while the last change to the unsent text is not in the store. */
  textStored(): boolean;
};

export function createDocSession(options: {
  assetId: string;
  title: string;
  userId: string;
  deps: DocSyncDeps;
  touched?: DocOpenOptions['touched'];
}): TrackedDocSession {
  const { assetId, title, userId, deps } = options;
  const reader = unsavedReader(options.touched);

  const state = new SessionState(() => {
    emit();
    if (joined && (state.phase === 'live' || state.phase === 'draining')) pumpQueue();
  }, reader);
  const { queue } = state;
  const pacer = new FramePacer();
  const backoff = new ReconnectBackoff();
  const limit = new LimitState();
  const restore = new RestoreTracker();
  const next = new NextStep(deps.clock, () => deps.page.online());

  let destroyed = false;
  let attemptId = 0;
  let online = deps.page.online();
  let visible = deps.page.visible();
  let joined = false;
  let waitingSync: { diff: Uint8Array; fetchedState: Uint8Array | null } | null = null;
  let waitingUpdates: Uint8Array[] = [];

  let activeSocket: DocSocket | null = null;
  /** Set while an HTTP call is under way. */
  let call: AbortController | null = null;

  let openTimer: unknown = null;
  let syncTimer: unknown = null;
  let ackTimer: unknown = null;
  let paceTimer: unknown = null;
  let holdHelloTimer: unknown = null;

  const unsentSaver = new UnsentSaver(userId, assetId, title, deps.unsentText, deps.clock, reader.read, () => ({
    doc: state.doc,
    queued: state.unsent().map((entry) => entry.bytes),
    recovery: state.recovery,
  }));

  const presence = new PresenceController(deps.clock, (frame) => {
    if (destroyed || !joined || !activeSocket) return;
    pacer.record(deps.clock.now(), frame.length);
    activeSocket.send(frame);
  });

  const snapshot = () => state.snapshot(online, restore.isRunning);
  const store = new SnapshotStore(snapshot());

  function emit(): void {
    state.forgetSavedReads();
    unsentSaver.observe();
    store.update(snapshot());
  }

  function clearTimer(id: unknown): null {
    if (id !== null) deps.clock.clearTimeout(id);
    return null;
  }

  function clearAttemptTimers(): void {
    openTimer = clearTimer(openTimer);
    syncTimer = clearTimer(syncTimer);
    ackTimer = clearTimer(ackTimer);
    paceTimer = clearTimer(paceTimer);
    holdHelloTimer = clearTimer(holdHelloTimer);
  }

  function finishSocket(ws: DocSocket, byClient: boolean, freedPlace = true): void {
    if (ws !== activeSocket) return;
    activeSocket = null;
    clearAttemptTimers();
    joined = false;
    presence.onDisconnect();
    if (byClient) ws.close();
    if (freedPlace) deps.peers.socketClosed();
  }

  function cancelActiveWork(): number {
    attemptId += 1;
    next.clear();
    clearAttemptTimers();
    call?.abort();
    call = null;
    if (activeSocket) finishSocket(activeSocket, true);
    return attemptId;
  }

  const isCurrent = (id: number): boolean => !destroyed && id === attemptId;

  /** Every call that answers later starts here: a destroyed session starts none. */
  function ask<T>(run: () => Promise<T>): Promise<T> {
    return destroyed ? Promise.reject(new Error('destroyed')) : run();
  }

  /** Runs one HTTP call that `cancelActiveWork` can abort. */
  function underWay<T>(run: (abort: AbortController) => Promise<T>): Promise<T> {
    return ask(() => {
      const abort = new AbortController();
      call = abort;
      return run(abort).finally(() => {
        if (call === abort) call = null;
      });
    });
  }

  // The deadline starts inside the turn: waiting for another tab's read is not this one's silence.
  const readState = (): Promise<ReadState> =>
    underWay((abort) =>
      deps.stateTurn(() => answerWithin(deps.clock, abort, () => deps.readState(assetId, abort.signal))),
    ).then(openState);

  const core: SessionCore = {
    deps,
    state,
    next,
    backoff,
    restore,
    isDestroyed: () => destroyed,
    isCurrent,
    cancelActiveWork,
    readState,
    // Not under way: newer work does not abort it.
    sessionAlive: () => ask(() => answerWithin(deps.clock, new AbortController(), () => deps.sessionAlive())),
    startAttempt: () => void startAttempt(),
    emit,
  };
  const flows = createRefusalHandlers(core);
  const socketEnd = createSocketEndHandlers(core, limit, flows, () => pacer.halve());

  /** The server ended the socket: by a close, or by the ERROR it queues together with one. */
  function socketEnded(ws: DocSocket, id: number, end: { code: number; error: string | null }): void {
    if (ws !== activeSocket) return;
    const wasJoined = joined;
    // Refused for a place before SYNC, it freed none: telling the other tabs would wake them in turns.
    finishSocket(ws, end.error !== null, wasJoined || classifyEnd(end) !== 'limited');
    if (isCurrent(id)) socketEnd.routeClose(end.code, end.error, wasJoined);
  }

  /** Gives up a socket that stayed silent, as if the connection was lost. */
  function loseSocket(ws: DocSocket, id: number): void {
    if (!isCurrent(id) || ws !== activeSocket) return;
    finishSocket(ws, true);
    socketEnd.handleRetryEnd();
  }

  function restartAckTimer(id: number): void {
    ackTimer = clearTimer(ackTimer);
    if (queue.inFlight === 0 || !activeSocket) return;
    const ws = activeSocket;
    ackTimer = deps.clock.setTimeout(() => {
      ackTimer = null;
      loseSocket(ws, id);
    }, ACK_TIMEOUT_MS);
  }

  function pumpQueue(): void {
    paceTimer = clearTimer(paceTimer);
    if (destroyed || !joined || !activeSocket || state.generation === null) return;
    const id = attemptId;
    while (joined && activeSocket) {
      const entry = queue.nextToSend();
      if (!entry) break;
      const frame = encodeUpdate(state.generation, entry.bytes);
      const now = deps.clock.now();
      const wait = pacer.waitMs(now, frame.length);
      if (wait > 0) {
        paceTimer = deps.clock.setTimeout(() => {
          paceTimer = null;
          if (isCurrent(id)) pumpQueue();
        }, wait);
        return;
      }
      pacer.record(now, frame.length);
      queue.markSent();
      activeSocket.send(frame);
      if (ackTimer === null) restartAckTimer(id);
    }
  }

  /** False when the server's bytes cannot be read; the socket is then given up. */
  const applyServer = (...updates: (Uint8Array | null)[]): boolean =>
    state.doc === null || applyServerBytes(state.doc, updates);

  function goLive(): void {
    state.goTo('live');
    backoff.recordLive(deps.clock.now());
  }

  function takeRole(role: DocRole): void {
    // Before SYNC there is nothing to change: SYNC brings the role.
    if (!joined || role === state.role) return;
    state.role = role;
    if (role === 'editor') {
      // The server has said itself that this person may edit, so earlier losses say nothing now.
      socketEnd.forgetLosses();
      if (state.notice?.kind === 'accessLost') state.notice = null;
    }
    emit();
    pumpQueue();
  }

  function handleMessage(ws: DocSocket, id: number, data: ArrayBuffer): void {
    if (!isCurrent(id) || ws !== activeSocket) return;
    const frame = decodeServerFrame(data);
    if (!frame) return;
    // The SYNC timer runs exactly from HELLO to SYNC.
    if (!fitsSocket(frame, { generation: state.generation, joined, syncOwed: syncTimer !== null })) {
      return loseSocket(ws, id);
    }

    // Nothing waits for the close: what would happen in between must not meet a refused socket.
    if (frame.type === 'error') return socketEnded(ws, id, { code: 1006, error: frame.code });
    if (frame.type === 'awareness') return presence.emitAwareness(frame.peer);
    if (frame.type === 'comments') return presence.emitComment(frame.threadId);
    if (frame.type === 'role') return takeRole(frame.role);
    if (frame.type === 'update') {
      if (state.phase === 'draining') waitingUpdates.push(frame.update);
      else if (!applyServer(frame.update)) loseSocket(ws, id);
      return;
    }
    if (frame.type === 'ack') {
      if (!joined || !queue.ack()) return;
      restartAckTimer(id);
      if (state.phase === 'draining' && !queue.draining) {
        const pending = waitingSync;
        const updates = waitingUpdates;
        waitingSync = null;
        waitingUpdates = [];
        // Each change by itself, as while live: read in one step, a deletion in one hides what another took.
        const read = pending && applyServer(pending.fetchedState, pending.diff) && updates.every((one) => isCurrent(id) && applyServer(one));
        // Whoever follows the document may have ended the session between two changes.
        if (!isCurrent(id)) return;
        if (pending && !read) {
          loseSocket(ws, id);
          return emit();
        }
        goLive();
      }
      pumpQueue();
      emit();
      return;
    }

    const refused = frame.role !== 'editor' && queue.size > 0;
    // A refused SYNC never applies its diff, so only here is it read on its own.
    if (refused && !canRead(frame.diff)) return loseSocket(ws, id);

    syncTimer = clearTimer(syncTimer);
    flows.synced();
    limit.onSync();
    state.role = frame.role;
    if (frame.role === 'editor' && state.notice?.kind === 'accessLost') state.notice = null;
    joined = true;
    socketEnd.joinedAs(frame.role);

    if (refused) return flows.refuse({ kind: 'accessLost', canRead: true }, 'join');

    const fetched = state.fetched?.generation === frame.generation ? state.fetched.update : null;
    state.fetched = null;
    waitingUpdates = [];

    if (queue.beginSync()) {
      state.everLive = true;
      waitingSync = { diff: frame.diff, fetchedState: fetched };
      state.goTo('draining');
      state.unsayConnectionNotice();
      emit();
      pumpQueue();
    } else {
      waitingSync = null;
      // Not live, and never was, until the diff has been read.
      if (!applyServer(fetched, frame.diff)) return loseSocket(ws, id);
      state.everLive = true;
      goLive();
      state.unsayConnectionNotice();
      emit();
    }
    presence.onSync();
  }

  function sendHello(ws: DocSocket, id: number): void {
    const { doc, generation, fetched } = state;
    if (!isCurrent(id) || ws !== activeSocket || generation === null || !doc) return;
    const stateVector =
      fetched?.generation === generation ? Y.encodeStateVectorFromUpdate(fetched.update) : Y.encodeStateVector(doc);
    ws.send(encodeHello(generation, stateVector));
    limit.markHelloSent();
    syncTimer = clearTimer(syncTimer);
    syncTimer = deps.clock.setTimeout(() => {
      syncTimer = null;
      loseSocket(ws, id);
    }, SYNC_TIMEOUT_MS);
  }

  function openSocket(id: number, ticket: string, ticketFetchedAt: number): void {
    queue.resetConnection();
    const ws = deps.openSocket(assetId);
    activeSocket = ws;
    joined = false;
    openTimer = deps.clock.setTimeout(() => {
      openTimer = null;
      loseSocket(ws, id);
    }, OPEN_TIMEOUT_MS);

    if (!state.everLive && state.phase === 'loading') {
      state.goTo('joining');
      emit();
    }

    ws.onOpen = () => {
      if (!isCurrent(id) || ws !== activeSocket) return;
      openTimer = clearTimer(openTimer);
      if (deps.clock.now() - ticketFetchedAt > TICKET_MAX_AGE_MS) {
        finishSocket(ws, true);
        void startAttempt();
        return;
      }
      ws.send(encodeAuth(ticket));
      const { holdHelloMs } = limit.beginAttempt();
      if (holdHelloMs === 0) return sendHello(ws, id);
      holdHelloTimer = deps.clock.setTimeout(() => {
        holdHelloTimer = null;
        sendHello(ws, id);
      }, holdHelloMs);
    };
    ws.onMessage = (data) => handleMessage(ws, id, data);
    ws.onClose = (code) => socketEnded(ws, id, { code, error: null });
  }

  async function startAttempt(): Promise<void> {
    if (destroyed) return;
    // A stale copy is never joined: the fresh state is read first.
    if (state.stale) return flows.replace();
    const id = cancelActiveWork();
    if (!deps.page.online() || (state.doc === null && !deps.page.visible())) return next.park(core.startAttempt);

    try {
      if (state.doc === null || state.generation === null) {
        const read = await readState();
        if (!isCurrent(id)) return;
        state.adopt(read.doc, read.generation);
      }

      const ticketFetchedAt = deps.clock.now();
      const ticket = await underWay((abort) =>
        answerWithin(deps.clock, abort, () => deps.fetchTicket(assetId, abort.signal)),
      );
      if (isCurrent(id)) openSocket(id, ticket, ticketFetchedAt);
    } catch (err) {
      if (isCurrent(id)) flows.httpFailed(err, core.startAttempt);
    }
  }

  /** A socket from before the network went away may be dead without saying so. */
  function replaceSocket(ws: DocSocket): void {
    const wasJoined = joined;
    const now = deps.clock.now();
    finishSocket(ws, true);
    queue.resetConnection();
    backoff.onDisconnect(now);
    if (wasJoined) limit.onLiveLost(now);
    if (state.phase !== 'paused') state.goTo(state.waitingPhase());
    emit();
    void startAttempt();
  }

  const unsubPage = deps.page.onChange(() => {
    if (destroyed) return;
    const becameOnline = !online && deps.page.online();
    const becameVisible = !visible && deps.page.visible();
    online = deps.page.online();
    visible = deps.page.visible();
    if (!visible) unsentSaver.flush();
    emit();

    if (!online) return;
    if (becameOnline && activeSocket) return replaceSocket(activeSocket);
    if (activeSocket || call) return;
    // A paused document keeps its own pace; only a network that came back hurries it.
    if (becameOnline || (becameVisible && state.phase !== 'paused')) next.hurry();
  });

  const unsubPeers = deps.peers.onSocketClosed(() => {
    if (destroyed || !limit.isPausedForDocumentLimit || state.phase !== 'paused' || !deps.page.online()) return;
    if (activeSocket || call) return;
    next.sooner(limit.peerClosedDelay(deps.random), core.startAttempt);
  });

  void startAttempt();

  /** What `continueEditing` and `retry` share. */
  function goOn(phase: () => void): void {
    state.unsayConnectionNotice();
    backoff.reset();
    limit.reset();
    queue.resetStuck();
    phase();
    emit();
    void startAttempt();
  }

  return {
    assetId,
    getSnapshot: () => store.get(),
    subscribe: (run: () => void) => store.subscribe(run),
    textStored: () => unsentSaver.stored,
    storeUnsent: () => unsentSaver.flush(),
    continueEditing() {
      if (destroyed) return;
      if (state.notice?.kind === 'changeRefused') state.dismissNotice();
      goOn(() => {
        if (state.stale) state.stale.then = 'join';
        state.goTo(state.stale || !state.doc ? 'loading' : 'joining');
      });
    },
    retry() {
      if (destroyed) return;
      goOn(() => {
        if (state.stale?.then === 'stay') state.stale.then = 'join';
        state.goTo(state.stale || !state.doc ? 'loading' : state.waitingPhase());
      });
    },
    dismissNotice() {
      if (state.dismissNotice()) emit();
    },
    dismissRecovery() {
      if (state.dismissRecovery()) emit();
    },
    unsentCopy() {
      const unsent = state.unsent().map((entry) => entry.bytes);
      return state.doc && unsent.length > 0 ? buildUnsentCopy(state.doc, unsent, reader.read) : null;
    },
    settled: () => !restore.isRunning && !(state.stale && !state.stale.shown),
    restoreStarted() {
      if (destroyed) return;
      restore.start();
      emit();
    },
    restoreSettled(outcome: RestoreOutcome) {
      if (destroyed) return;
      // A copy on its way to being shown read only has no socket coming either.
      const socketWillCome = !['paused', 'readOnly', 'stopped'].includes(state.phase) && state.stale?.then !== 'readOnly';
      const action = restore.settle(outcome, state.generation, socketWillCome);
      if (action.action === 'notice') state.say({ kind: 'restored', by: action.by });
      else if (action.action === 'reloadNow') flows.restored(action.restoredGeneration);
      emit();
    },
    setAwareness(peerState: Record<string, unknown> | null) {
      if (!destroyed) presence.setAwareness(peerState, joined && activeSocket !== null);
    },
    onAwareness: (run: (peer: PeerAwareness) => void) => presence.onAwareness(run),
    onComments: (run: (threadId: string | null) => void) => presence.onComments(run),
    destroy() {
      if (destroyed) return;
      // First, while the session still reads: what the store does not have yet.
      runEach(() => unsentSaver.flush());
      destroyed = true;
      runEach(
        cancelActiveWork,
        () => next.close(),
        unsubPage,
        unsubPeers,
        () => state.unbind(),
        () => presence.destroy(),
        () => unsentSaver.destroy(),
        () => store.clear(),
      );
    },
  };
}
