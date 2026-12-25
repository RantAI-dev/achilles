import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { createLocalLinkMonitor, LINK_STALL_MS, type LinkTransport } from '../localLinkMonitor';

class FakeTransport implements LinkTransport {
  connectionState = 'connected';
  iceConnectionState = 'connected';
  packetsReceived = 0;
  packetsSent = 0;
  responsesReceived = 0;

  getConnectionState(): string {
    return this.connectionState;
  }

  getICEConnectionState(): string {
    return this.iceConnectionState;
  }

  getStats(): Promise<Map<string, unknown>> {
    return Promise.resolve(
      new Map<string, unknown>([
        ['inbound-1', { type: 'inbound-rtp', packetsReceived: this.packetsReceived }],
        ['outbound-1', { type: 'outbound-rtp', packetsSent: this.packetsSent }],
        ['pair-1', { type: 'candidate-pair', responsesReceived: this.responsesReceived }],
      ])
    );
  }
}

function monitorWith(transports: FakeTransport[]) {
  const onDown = mock(() => {});
  const onUp = mock(() => {});
  const monitor = createLocalLinkMonitor({
    transports: () => transports,
    onDown,
    onUp,
  });
  return { monitor, onDown, onUp };
}

describe('createLocalLinkMonitor', () => {
  it('calls down once when a connected PC reports disconnected, and up once when it returns', async () => {
    const transport = new FakeTransport();
    const { monitor, onDown, onUp } = monitorWith([transport]);
    await monitor.pollOnce();
    expect(onDown).not.toHaveBeenCalled();

    transport.connectionState = 'disconnected';
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);
    expect(monitor.isDown()).toBe(true);
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);

    transport.connectionState = 'connected';
    await monitor.pollOnce();
    expect(onUp).toHaveBeenCalledTimes(1);
    expect(monitor.isDown()).toBe(false);
    await monitor.pollOnce();
    expect(onUp).toHaveBeenCalledTimes(1);
  });

  it('treats a failed ICE state on a connected transport as down', async () => {
    const transport = new FakeTransport();
    const { monitor, onDown } = monitorWith([transport]);
    await monitor.pollOnce();
    transport.iceConnectionState = 'failed';
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);
  });

  it('never goes down before a transport was ever connected', async () => {
    const transport = new FakeTransport();
    transport.connectionState = 'connecting';
    transport.iceConnectionState = 'connecting';
    const { monitor, onDown } = monitorWith([transport]);
    await monitor.pollOnce();
    transport.connectionState = 'disconnected';
    transport.iceConnectionState = 'disconnected';
    await monitor.pollOnce();
    expect(onDown).not.toHaveBeenCalled();
    expect(monitor.isDown()).toBe(false);
  });

  it('ignores new, connecting and closed states and an empty transport list', async () => {
    const transport = new FakeTransport();
    transport.connectionState = 'new';
    const first = monitorWith([transport]);
    await first.monitor.pollOnce();
    transport.connectionState = 'closed';
    await first.monitor.pollOnce();
    expect(first.onDown).not.toHaveBeenCalled();

    const empty = monitorWith([]);
    await empty.monitor.pollOnce();
    expect(empty.onDown).not.toHaveBeenCalled();
  });

  it('never goes down in a quiet solo room whose consent responses keep advancing', async () => {
    const transport = new FakeTransport();
    const { monitor, onDown } = monitorWith([transport]);
    for (let poll = 0; poll < 60; poll += 1) {
      transport.responsesReceived += 1;
      await monitor.pollOnce();
    }
    expect(onDown).not.toHaveBeenCalled();
    expect(monitor.isDown()).toBe(false);
  });

  it('never stalls without an activity baseline', async () => {
    const transport = new FakeTransport();
    const { monitor, onDown } = monitorWith([transport]);
    for (let poll = 0; poll < 30; poll += 1) {
      await monitor.pollOnce();
    }
    expect(onDown).not.toHaveBeenCalled();
  });

  it('goes down when all activity stalls for the stall window, and up when media resumes', async () => {
    const transport = new FakeTransport();
    transport.packetsReceived = 500;
    transport.responsesReceived = 20;
    const { monitor, onDown, onUp } = monitorWith([transport]);
    await monitor.pollOnce();
    expect(onDown).not.toHaveBeenCalled();

    const silentPolls = LINK_STALL_MS / 1000 - 1;
    for (let poll = 0; poll < silentPolls; poll += 1) {
      await monitor.pollOnce();
    }
    expect(onDown).not.toHaveBeenCalled();
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);

    transport.packetsReceived = 900;
    await monitor.pollOnce();
    expect(onUp).toHaveBeenCalledTimes(1);
    expect(monitor.isDown()).toBe(false);
  });

  it('stays up when the sum falls once and then grows again', async () => {
    const transport = new FakeTransport();
    transport.packetsReceived = 9000;
    const { monitor, onDown } = monitorWith([transport]);
    await monitor.pollOnce();
    // A receiver was given to another track: its count starts from zero.
    transport.packetsReceived = 40;
    for (let poll = 0; poll < 20; poll += 1) {
      await monitor.pollOnce();
      transport.packetsReceived += 50;
    }
    expect(onDown).not.toHaveBeenCalled();
    expect(monitor.isDown()).toBe(false);
  });

  it('still goes down after the stall window when the sum falls and then stands still', async () => {
    const transport = new FakeTransport();
    transport.packetsReceived = 9000;
    const { monitor, onDown } = monitorWith([transport]);
    await monitor.pollOnce();
    transport.packetsReceived = 40;
    const silentPolls = LINK_STALL_MS / 1000 - 1;
    for (let poll = 0; poll < silentPolls; poll += 1) {
      await monitor.pollOnce();
    }
    expect(onDown).not.toHaveBeenCalled();
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);
  });

  it('starts unproven for a replacement transport object', async () => {
    const first = new FakeTransport();
    const transports = [first];
    const { monitor, onDown } = monitorWith(transports);
    await monitor.pollOnce();
    const replacement = new FakeTransport();
    replacement.connectionState = 'disconnected';
    replacement.iceConnectionState = 'disconnected';
    transports[0] = replacement;
    await monitor.pollOnce();
    expect(onDown).not.toHaveBeenCalled();
  });

  it('goes down when any one transport drops while another stays connected', async () => {
    const publisher = new FakeTransport();
    const subscriber = new FakeTransport();
    const { monitor, onDown } = monitorWith([publisher, subscriber]);
    await monitor.pollOnce();
    subscriber.connectionState = 'failed';
    await monitor.pollOnce();
    expect(onDown).toHaveBeenCalledTimes(1);
  });
});

describe('createLocalLinkMonitor timers', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('polls on its interval until stopped', async () => {
    const transport = new FakeTransport();
    const { monitor, onDown, onUp } = monitorWith([transport]);
    monitor.start();
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();

    transport.connectionState = 'disconnected';
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();
    expect(onDown).toHaveBeenCalledTimes(1);

    monitor.stop();
    transport.connectionState = 'connected';
    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(onUp).not.toHaveBeenCalled();
  });
});
