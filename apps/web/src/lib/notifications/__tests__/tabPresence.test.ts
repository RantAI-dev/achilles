import { describe, expect, it } from 'bun:test';
import { createTabPresence } from '../tabPresence';
import { FakeBroadcastBus } from './tabBus';

function clockAt(start: number) {
  return { now: start };
}

function makeTab(
  bus: FakeBroadcastBus,
  clock: { now: number },
  tabId: string,
  local: { visible: boolean; focused: boolean },
  options: { staleMs?: number; viewed?: string | null } = {}
) {
  return createTabPresence({
    tabId,
    now: () => clock.now,
    getLocal: () => local,
    getViewedConversationId: () => options.viewed ?? null,
    createChannel: (name) => bus.open(name),
    heartbeatMs: 0,
    staleMs: options.staleMs,
  });
}

describe('createTabPresence with two simulated tabs', () => {
  it('learns a sibling from its announce and reports whether the sibling is visible and focused', () => {
    const bus = new FakeBroadcastBus();
    const clock = clockAt(1000);
    const a = makeTab(bus, clock, 'A', { visible: true, focused: true }, { viewed: 'conv-x' });
    const b = makeTab(bus, clock, 'B', { visible: false, focused: false });

    // B's ping makes A answer with its state, so B knows A straight away.
    expect(b.siblingFocused()).toBe(true);
    expect(b.siblings()).toEqual([
      { tabId: 'A', visible: true, focused: true, viewedConversationId: 'conv-x', receivedAt: 1000 },
    ]);
    // A never counts itself.
    expect(a.siblings().map((s) => s.tabId)).toEqual(['B']);
    expect(a.siblingFocused()).toBe(false);

    a.stop();
    b.stop();
  });

  it('stops counting a sibling once it is hidden, and counts it again when it is focused', () => {
    const bus = new FakeBroadcastBus();
    const clock = clockAt(1000);
    const aLocal = { visible: true, focused: true };
    const a = makeTab(bus, clock, 'A', aLocal);
    const b = makeTab(bus, clock, 'B', { visible: false, focused: false });
    expect(b.siblingFocused()).toBe(true);

    aLocal.visible = false;
    aLocal.focused = false;
    a.announce();
    expect(b.siblingFocused()).toBe(false);

    aLocal.visible = true;
    aLocal.focused = true;
    a.announce();
    expect(b.siblingFocused()).toBe(true);

    a.stop();
    b.stop();
  });

  it('prunes a sibling that has not announced within the stale window', () => {
    const bus = new FakeBroadcastBus();
    const clock = clockAt(1000);
    const a = makeTab(bus, clock, 'A', { visible: true, focused: true }, { staleMs: 5000 });
    const b = makeTab(bus, clock, 'B', { visible: false, focused: false }, { staleMs: 5000 });
    expect(b.siblingFocused()).toBe(true);

    clock.now += 5001;
    expect(b.siblingFocused()).toBe(false);
    expect(b.siblings()).toEqual([]);

    a.stop();
    b.stop();
  });

  it('forgets a sibling the moment it says bye, so a closed tab stops suppressing alerts', () => {
    const bus = new FakeBroadcastBus();
    const clock = clockAt(1000);
    const a = makeTab(bus, clock, 'A', { visible: true, focused: true });
    const b = makeTab(bus, clock, 'B', { visible: false, focused: false });
    expect(b.siblingFocused()).toBe(true);

    a.stop();
    expect(b.siblingFocused()).toBe(false);
    b.stop();
  });

  it('decides alone when the browser has no BroadcastChannel', () => {
    const clock = clockAt(1000);
    const tab = createTabPresence({
      tabId: 'solo',
      now: () => clock.now,
      getLocal: () => ({ visible: true, focused: true }),
      createChannel: () => null,
      heartbeatMs: 0,
    });
    expect(tab.siblingFocused()).toBe(false);
    expect(() => tab.announce()).not.toThrow();
    expect(() => tab.stop()).not.toThrow();
  });

  it('ignores malformed messages on the channel', () => {
    const bus = new FakeBroadcastBus();
    const clock = clockAt(1000);
    const b = makeTab(bus, clock, 'B', { visible: false, focused: false });
    const rogue = bus.open('achilles-notify');
    rogue.postMessage({ type: 'state', tabId: 'R', visible: 'yes' });
    rogue.postMessage('hello');
    expect(b.siblings()).toEqual([]);

    rogue.postMessage({ type: 'state', tabId: 'R', visible: true, focused: true, viewedConversationId: null });
    expect(b.siblingFocused()).toBe(true);

    b.stop();
  });
});
