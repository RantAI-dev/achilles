export type PresenceStatus = 'online' | 'offline';

export interface EventPayload {
  id: string;
  type: string;
  occurredAt: string;
  tenantId: string;
  data: unknown;
}

export type ServerFrame =
  | { type: 'ready'; userId: string; orgId: string }
  | { type: 'pong' }
  | { type: 'presence.snapshot'; users: Array<{ userId: string; status: PresenceStatus }> }
  | { type: 'presence.changed'; userId: string; status: PresenceStatus }
  | { type: 'event'; event: EventPayload }
  | { type: 'resync' }
  | { type: 'error'; error: { code: string; message: string; requestId: string } };

export type UserEventListener = (frame: ServerFrame) => void;
export type PresenceListener = (userId: string, status: PresenceStatus) => void;
export type DisconnectListener = () => void;

interface UserPresenceState {
  readyCount: number;
  inGrace: boolean;
  generation: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveSocketEntry {
  userId: string;
  orgId: string;
  sessionToken: string | null;
  disconnect: DisconnectListener;
}

const OFFLINE_GRACE_MS = 5000;

function userTopicKey(orgId: string, userId: string): string {
  return `${orgId}:${userId}`;
}

export class DemoEventBus {
  private userListeners = new Map<string, Set<UserEventListener>>();
  private presenceListeners = new Map<string, Set<PresenceListener>>();
  private presenceState = new Map<string, UserPresenceState>();
  private activeSockets = new Map<number, ActiveSocketEntry>();
  private nextSocketId = 1;

  reset(): void {
    for (const p of this.presenceState.values()) {
      if (p.graceTimer !== null) {
        clearTimeout(p.graceTimer);
      }
    }
    this.presenceState.clear();
    this.userListeners.clear();
    this.presenceListeners.clear();
    for (const entry of [...this.activeSockets.values()]) {
      entry.disconnect();
    }
    this.activeSockets.clear();
  }

  subscribeUser(orgId: string, userId: string, listener: UserEventListener): () => void {
    const key = userTopicKey(orgId, userId);
    let set = this.userListeners.get(key);
    if (!set) {
      set = new Set();
      this.userListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.userListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.userListeners.delete(key);
      }
    };
  }

  publishToUser(orgId: string, userId: string, event: EventPayload): void {
    const listeners = this.userListeners.get(userTopicKey(orgId, userId));
    if (!listeners || listeners.size === 0) return;
    const frame: ServerFrame = { type: 'event', event };
    for (const listener of [...listeners]) {
      listener(frame);
    }
  }

  subscribePresence(userId: string, listener: PresenceListener): () => void {
    let set = this.presenceListeners.get(userId);
    if (!set) {
      set = new Set();
      this.presenceListeners.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.presenceListeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.presenceListeners.delete(userId);
      }
    };
  }

  presenceOf(userId: string): PresenceStatus {
    const state = this.presenceState.get(userId);
    return state && (state.readyCount > 0 || state.inGrace) ? 'online' : 'offline';
  }

  registerSocket(
    orgId: string,
    userId: string,
    sessionToken: string | null,
    disconnect: DisconnectListener
  ): number {
    const id = this.nextSocketId++;
    this.activeSockets.set(id, { orgId, userId, sessionToken, disconnect });
    this.socketReady(userId);
    return id;
  }

  unregisterSocket(id: number): void {
    const entry = this.activeSockets.get(id);
    if (!entry) return;
    this.activeSockets.delete(id);
    this.socketClosed(entry.userId);
  }

  countUserSockets(userId: string): number {
    let count = 0;
    for (const entry of this.activeSockets.values()) {
      if (entry.userId === userId) count += 1;
    }
    return count;
  }

  disconnectSession(sessionToken: string): void {
    for (const entry of [...this.activeSockets.values()]) {
      if (entry.sessionToken === sessionToken) {
        entry.disconnect();
      }
    }
  }

  disconnectUser(userId: string, orgId?: string): void {
    for (const entry of [...this.activeSockets.values()]) {
      if (entry.userId === userId && (orgId === undefined || entry.orgId === orgId)) {
        entry.disconnect();
      }
    }
  }

  private socketReady(userId: string): void {
    let entry = this.presenceState.get(userId);
    if (!entry) {
      entry = { readyCount: 0, inGrace: false, generation: 0, graceTimer: null };
      this.presenceState.set(userId, entry);
    }
    const wasOnline = entry.readyCount > 0 || entry.inGrace;
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    entry.readyCount += 1;
    entry.inGrace = false;
    entry.generation += 1;
    if (!wasOnline) {
      this.publishPresence(userId, 'online');
    }
  }

  private socketClosed(userId: string): void {
    const entry = this.presenceState.get(userId);
    if (!entry) return;
    entry.readyCount = Math.max(0, entry.readyCount - 1);
    if (entry.readyCount > 0) return;

    entry.generation += 1;
    entry.inGrace = true;
    const expectedGen = entry.generation;
    const timer = setTimeout(() => {
      const current = this.presenceState.get(userId);
      if (!current || current.readyCount > 0 || !current.inGrace || current.generation !== expectedGen) {
        return;
      }
      this.presenceState.delete(userId);
      this.publishPresence(userId, 'offline');
    }, OFFLINE_GRACE_MS);
    // Keep grace timers from keeping `bun test` alive after sockets close.
    (timer as unknown as { unref?: () => void }).unref?.();
    entry.graceTimer = timer;
  }

  private publishPresence(userId: string, status: PresenceStatus): void {
    const listeners = this.presenceListeners.get(userId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      listener(userId, status);
    }
  }
}
