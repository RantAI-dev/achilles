/**
 * Watches the room's peer connections for a dead local link.
 *
 * LiveKit's own reconnecting signal is slow under a total packet drop: the signal
 * ping timeout is 20-30 s and the transport manager ignores a PC in `disconnected`,
 * so neither fires inside 10 s. The browser knows sooner: ICE consent checks stop
 * being answered and the PC reports `disconnected` after about 5 s. This monitor
 * polls the transports once a second and calls `onDown` when either:
 * - a transport that was connected reports `disconnected` or `failed` (PC or ICE), or
 * - media and ICE-consent activity (`packetsReceived`/`packetsSent` plus candidate-pair
 *   `responsesReceived`) stops advancing for the whole stall window.
 *
 * A quiet room is safe: consent responses keep advancing the activity counter every
 * few seconds even with every track muted, a transport that never reached `connected`
 * cannot go down, and a room with no activity baseline at all never stalls. A fresh
 * transport object (full reconnect) starts unproven, so no stale state carries over.
 * The stall is counted in polls, not wall-clock reads: polls are the clock here.
 * Each poll compares the sum with the last sum above zero, so a sum that falls because a
 * stats entry left or started anew counts as silent polls until it grows again, and never
 * has to climb back over an old high. A poll without stats keeps the sum it compares with.
 */
export interface LinkTransport {
  getConnectionState(): string;
  getICEConnectionState?(): string;
  getStats?(): Promise<unknown> | undefined;
}

export const LINK_POLL_MS = 1000;
export const LINK_STALL_MS = 7000;

export interface LocalLinkMonitorOptions {
  transports: () => LinkTransport[];
  onDown: () => void;
  onUp: () => void;
  pollMs?: number;
  stallMs?: number;
}

export interface LocalLinkMonitor {
  start(): void;
  stop(): void;
  isDown(): boolean;
  pollOnce(): Promise<void>;
}

interface TransportState {
  wasConnected: boolean;
  seenActivity: boolean;
  lastTotal: number;
  silentPolls: number;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function activityTotal(report: unknown): number {
  let total = 0;
  const visit = (stat: unknown): void => {
    if (!stat || typeof stat !== 'object') return;
    const entry = stat as {
      type?: unknown;
      packetsReceived?: unknown;
      packetsSent?: unknown;
      responsesReceived?: unknown;
    };
    if (entry.type === 'inbound-rtp') total += numberOrZero(entry.packetsReceived);
    else if (entry.type === 'outbound-rtp') total += numberOrZero(entry.packetsSent);
    else if (entry.type === 'candidate-pair') total += numberOrZero(entry.responsesReceived);
  };
  if (!report || typeof report !== 'object') return 0;
  const maybeForEach = (report as { forEach?: unknown }).forEach;
  if (typeof maybeForEach === 'function') {
    (maybeForEach as (callback: (value: unknown) => void) => void).call(report, visit);
  } else {
    for (const value of Object.values(report as Record<string, unknown>)) visit(value);
  }
  return total;
}

function safeState(read: () => string): string {
  try {
    return read();
  } catch {
    return '';
  }
}

function isDownState(state: string): boolean {
  return state === 'disconnected' || state === 'failed';
}

export function createLocalLinkMonitor(options: LocalLinkMonitorOptions): LocalLinkMonitor {
  const pollMs = options.pollMs ?? LINK_POLL_MS;
  const stallPolls = Math.max(1, Math.ceil((options.stallMs ?? LINK_STALL_MS) / pollMs));
  const states = new Map<LinkTransport, TransportState>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let down = false;
  let downByState = false;
  let polling = false;

  function stateFor(transport: LinkTransport): TransportState {
    let state = states.get(transport);
    if (!state) {
      state = { wasConnected: false, seenActivity: false, lastTotal: 0, silentPolls: 0 };
      states.set(transport, state);
    }
    return state;
  }

  async function pollOnce(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      const transports = options.transports();
      for (const key of [...states.keys()]) {
        if (!transports.includes(key)) states.delete(key);
      }
      if (transports.length === 0) return;

      let stateDown = false;
      let stalled = false;
      let anyConnected = false;
      let anyProgress = false;
      let anyBaseline = false;

      for (const transport of transports) {
        const state = stateFor(transport);
        const pc = safeState(() => transport.getConnectionState());
        const ice = transport.getICEConnectionState
          ? safeState(() => transport.getICEConnectionState!())
          : '';
        if (pc === 'connected' || ice === 'connected') state.wasConnected = true;
        if (pc === 'connected') anyConnected = true;
        if (state.wasConnected && (isDownState(pc) || isDownState(ice))) stateDown = true;

        let total = 0;
        try {
          const report = transport.getStats?.();
          if (report) total = activityTotal(await report);
        } catch {
          total = 0;
        }
        if (total > 0) {
          anyBaseline = true;
          state.seenActivity = true;
          if (total > state.lastTotal) {
            state.silentPolls = 0;
            anyProgress = true;
          } else {
            state.silentPolls += 1;
          }
          // The last sum above zero, not the highest one: a receiver that is used for another
          // track counts from zero again, and the sum must not have to climb back over its old high.
          state.lastTotal = total;
        } else if (state.seenActivity) {
          state.silentPolls += 1;
        }
        if (state.seenActivity && state.silentPolls >= stallPolls) stalled = true;
      }

      if (stateDown || stalled) {
        if (!down) {
          down = true;
          downByState = stateDown;
          options.onDown();
        } else if (stateDown) {
          downByState = true;
        }
      } else if (down && anyConnected && (anyProgress || downByState || !anyBaseline)) {
        down = false;
        downByState = false;
        options.onUp();
      }
    } finally {
      polling = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        void pollOnce();
      }, pollMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    isDown: () => down,
    pollOnce,
  };
}
