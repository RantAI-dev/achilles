import type { BroadcastChannelLike } from '../tabPresence';

/**
 * In-memory stand-in for BroadcastChannel: a message posted on one channel is delivered
 * synchronously to every other open channel with the same name. Lets a test run two tabs.
 */
export class FakeBroadcastBus {
  private readonly channels = new Set<FakeChannel>();

  open(name: string): BroadcastChannelLike {
    const channel = new FakeChannel(this, name);
    this.channels.add(channel);
    return channel;
  }

  remove(channel: FakeChannel): void {
    this.channels.delete(channel);
  }

  /** Number of channels currently open on the bus. */
  size(): number {
    return this.channels.size;
  }

  peersOf(channel: FakeChannel): FakeChannel[] {
    return [...this.channels].filter((c) => c !== channel);
  }
}

class FakeChannel implements BroadcastChannelLike {
  private readonly listeners: Array<(event: { data: unknown }) => void> = [];

  constructor(
    private readonly bus: FakeBroadcastBus,
    readonly name: string
  ) {}

  postMessage(message: unknown): void {
    for (const peer of this.bus.peersOf(this)) {
      if (peer.name === this.name) peer.deliver(structuredClone(message));
    }
  }

  addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.bus.remove(this);
  }

  private deliver(data: unknown): void {
    for (const listener of this.listeners) listener({ data });
  }
}
