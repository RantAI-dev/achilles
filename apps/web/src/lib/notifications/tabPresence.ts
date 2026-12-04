/**
 * Sibling-tab presence for OS alerts. Every open tab receives the same live frames, so without
 * this each tab would fire its own alert. Tabs announce their visibility and focus on a
 * BroadcastChannel, and only tabs of the same user count as siblings.
 */

export const TAB_PRESENCE_CHANNEL = 'achilles-notify';
/** Each tab re-announces this often, so a tab that stays visible never looks stale. */
export const TAB_PRESENCE_HEARTBEAT_MS = 2000;
/** A tab not heard from for this long is treated as gone (closed without a `bye`, or frozen). */
export const TAB_PRESENCE_STALE_MS = 6000;

export interface TabPresenceState {
  tabId: string;
  userId: string;
  visible: boolean;
  focused: boolean;
  /** Epoch ms when this tab's state last arrived. */
  receivedAt: number;
}

export interface TabLocalState {
  visible: boolean;
  focused: boolean;
}

/** This tab's visibility and focus, read from the document. Without a document: not visible. */
export function defaultLocalState(): TabLocalState {
  if (typeof document === 'undefined') return { visible: false, focused: false };
  return {
    visible: document.visibilityState === 'visible',
    focused: typeof document.hasFocus === 'function' && document.hasFocus(),
  };
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
}

type TabMessage =
  | {
      type: 'state';
      tabId: string;
      userId: string;
      visible: boolean;
      focused: boolean;
    }
  | { type: 'ping'; tabId: string; userId: string }
  | { type: 'bye'; tabId: string; userId: string };

export interface TabPresenceOptions {
  channelName?: string;
  tabId?: string;
  /** The user this tab is showing alerts for; null until the first notification arrives. */
  userId?: string | null;
  now?: () => number;
  getLocal?: () => TabLocalState;
  /** Returns null when the browser has no BroadcastChannel; this tab then decides alone. */
  createChannel?: (name: string) => BroadcastChannelLike | null;
  /** 0 disables the heartbeat timer; tests call `announce()` themselves. */
  heartbeatMs?: number;
  staleMs?: number;
}

export interface TabPresence {
  readonly tabId: string;
  /** Sets the user this tab shows alerts for. Peers of another user are ignored from then on. */
  setUserId(userId: string): void;
  /** Recomputes this tab's state and sends it to the sibling tabs. */
  announce(): void;
  /** Live sibling tabs of `userId`, this tab excluded. Stale entries are pruned on read. */
  siblings(): TabPresenceState[];
  /** True while a live sibling tab of `userId` is visible and focused. */
  siblingFocused(userId: string): boolean;
  stop(): void;
}

function newTabId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

function defaultCreateChannel(name: string): BroadcastChannelLike | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  return new BroadcastChannel(name);
}

function isTabMessage(value: unknown): value is TabMessage {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.tabId !== 'string' || typeof rec.userId !== 'string') return false;
  if (rec.type === 'ping' || rec.type === 'bye') return true;
  return (
    rec.type === 'state' && typeof rec.visible === 'boolean' && typeof rec.focused === 'boolean'
  );
}

export function createTabPresence(options: TabPresenceOptions = {}): TabPresence {
  const tabId = options.tabId ?? newTabId();
  const now = options.now ?? Date.now;
  const getLocal = options.getLocal ?? defaultLocalState;
  const staleMs = options.staleMs ?? TAB_PRESENCE_STALE_MS;
  const heartbeatMs = options.heartbeatMs ?? TAB_PRESENCE_HEARTBEAT_MS;
  const channel = (options.createChannel ?? defaultCreateChannel)(
    options.channelName ?? TAB_PRESENCE_CHANNEL
  );
  const peers = new Map<string, TabPresenceState>();
  let userId: string | null = options.userId ?? null;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  function send(message: TabMessage): void {
    try {
      channel?.postMessage(message);
    } catch {
      // A closed or unavailable channel leaves this tab deciding alone, as without presence.
    }
  }

  function announce(): void {
    if (stopped || userId === null) return;
    const local = getLocal();
    send({ type: 'state', tabId, userId, visible: local.visible, focused: local.focused });
  }

  function onMessage(data: unknown): void {
    if (stopped || !isTabMessage(data) || data.tabId === tabId) return;
    // Only tabs of the same user are siblings; anything else on the channel is ignored.
    if (userId === null || data.userId !== userId) return;
    if (data.type === 'ping') {
      announce();
    } else if (data.type === 'bye') {
      peers.delete(data.tabId);
    } else {
      peers.set(data.tabId, {
        tabId: data.tabId,
        userId: data.userId,
        visible: data.visible,
        focused: data.focused,
        receivedAt: now(),
      });
    }
  }

  function siblings(): TabPresenceState[] {
    const cutoff = now() - staleMs;
    const live: TabPresenceState[] = [];
    for (const [peerId, peer] of peers) {
      if (peer.receivedAt < cutoff) {
        peers.delete(peerId);
      } else {
        live.push(peer);
      }
    }
    return live;
  }

  const onWindowEvent = () => announce();
  const onPageHide = () => stop();

  function stop(): void {
    if (stopped) return;
    if (userId !== null) send({ type: 'bye', tabId, userId });
    stopped = true;
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onWindowEvent);
      window.removeEventListener('blur', onWindowEvent);
      window.removeEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onWindowEvent);
    }
    channel?.close();
    peers.clear();
  }

  if (channel) {
    channel.addEventListener('message', (event) => onMessage(event.data));
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowEvent);
      window.addEventListener('blur', onWindowEvent);
      window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onWindowEvent);
    }
    if (heartbeatMs > 0) {
      timer = setInterval(announce, heartbeatMs);
    }
    if (userId !== null) {
      // Ask the open siblings for their state, then say ours.
      send({ type: 'ping', tabId, userId });
      announce();
    }
  }

  return {
    tabId,
    setUserId(next) {
      if (stopped || next === userId) return;
      if (userId !== null) send({ type: 'bye', tabId, userId });
      userId = next;
      peers.clear();
      if (channel) {
        send({ type: 'ping', tabId, userId });
        announce();
      }
    },
    announce,
    siblings,
    siblingFocused: (forUser) =>
      userId === forUser && siblings().some((peer) => peer.visible && peer.focused),
    stop,
  };
}
