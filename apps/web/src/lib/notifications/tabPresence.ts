/**
 * Sibling-tab presence for OS alerts. Every open tab receives the same live frames, so without
 * this each tab would fire its own alert. Tabs announce their visibility and focus on a
 * BroadcastChannel, and a hidden tab stays quiet while a sibling is visible and focused.
 */

export const TAB_PRESENCE_CHANNEL = 'achilles-notify';
/** Each tab re-announces this often, so a tab that stays visible never looks stale. */
export const TAB_PRESENCE_HEARTBEAT_MS = 2000;
/** A tab not heard from for this long is treated as gone (closed without a `bye`, or frozen). */
export const TAB_PRESENCE_STALE_MS = 6000;

export interface TabPresenceState {
  tabId: string;
  visible: boolean;
  focused: boolean;
  viewedConversationId: string | null;
  /** Epoch ms when this tab's state last arrived. */
  receivedAt: number;
}

interface TabLocalState {
  visible: boolean;
  focused: boolean;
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
      visible: boolean;
      focused: boolean;
      viewedConversationId: string | null;
    }
  | { type: 'ping'; tabId: string }
  | { type: 'bye'; tabId: string };

export interface TabPresenceOptions {
  channelName?: string;
  tabId?: string;
  now?: () => number;
  getLocal?: () => TabLocalState;
  getViewedConversationId?: () => string | null;
  /** Returns null when the browser has no BroadcastChannel; this tab then decides alone. */
  createChannel?: (name: string) => BroadcastChannelLike | null;
  /** 0 disables the heartbeat timer; tests call `announce()` themselves. */
  heartbeatMs?: number;
  staleMs?: number;
}

export interface TabPresence {
  readonly tabId: string;
  /** Recomputes this tab's state and sends it to the sibling tabs. */
  announce(): void;
  /** Live sibling tabs, this tab excluded. Stale entries are pruned on read. */
  siblings(): TabPresenceState[];
  /** True while a live sibling tab is visible and focused. */
  siblingFocused(): boolean;
  stop(): void;
}

function newTabId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

function defaultLocal(): TabLocalState {
  if (typeof document === 'undefined') return { visible: false, focused: false };
  return {
    visible: document.visibilityState === 'visible',
    focused: typeof document.hasFocus === 'function' && document.hasFocus(),
  };
}

function defaultCreateChannel(name: string): BroadcastChannelLike | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  return new BroadcastChannel(name);
}

function isTabMessage(value: unknown): value is TabMessage {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.tabId !== 'string') return false;
  if (rec.type === 'ping' || rec.type === 'bye') return true;
  return (
    rec.type === 'state' &&
    typeof rec.visible === 'boolean' &&
    typeof rec.focused === 'boolean' &&
    (rec.viewedConversationId === null || typeof rec.viewedConversationId === 'string')
  );
}

export function createTabPresence(options: TabPresenceOptions = {}): TabPresence {
  const tabId = options.tabId ?? newTabId();
  const now = options.now ?? Date.now;
  const getLocal = options.getLocal ?? defaultLocal;
  const getViewed = options.getViewedConversationId ?? (() => null);
  const staleMs = options.staleMs ?? TAB_PRESENCE_STALE_MS;
  const heartbeatMs = options.heartbeatMs ?? TAB_PRESENCE_HEARTBEAT_MS;
  const channel = (options.createChannel ?? defaultCreateChannel)(
    options.channelName ?? TAB_PRESENCE_CHANNEL
  );
  const peers = new Map<string, TabPresenceState>();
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
    if (stopped) return;
    const local = getLocal();
    send({
      type: 'state',
      tabId,
      visible: local.visible,
      focused: local.focused,
      viewedConversationId: getViewed(),
    });
  }

  function onMessage(data: unknown): void {
    if (stopped || !isTabMessage(data) || data.tabId === tabId) return;
    if (data.type === 'ping') {
      announce();
    } else if (data.type === 'bye') {
      peers.delete(data.tabId);
    } else {
      peers.set(data.tabId, {
        tabId: data.tabId,
        visible: data.visible,
        focused: data.focused,
        viewedConversationId: data.viewedConversationId,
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
    send({ type: 'bye', tabId });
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
    // Ask the open siblings for their state, then say ours.
    send({ type: 'ping', tabId });
    announce();
  }

  return {
    tabId,
    announce,
    siblings,
    siblingFocused: () => siblings().some((peer) => peer.visible && peer.focused),
    stop,
  };
}
