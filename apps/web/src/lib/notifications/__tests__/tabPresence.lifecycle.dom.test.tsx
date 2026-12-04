import '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import { createTabPresence } from '../tabPresence';
import { FakeBroadcastBus } from './tabBus';

function pageEvent(type: 'pageshow' | 'pagehide', persisted: boolean): Event {
  const event = new Event(type);
  Object.defineProperty(event, 'persisted', { value: persisted });
  return event;
}

describe('tab presence across the page lifecycle', () => {
  it('leaves the bus on pagehide and rejoins on a persisted pageshow', () => {
    const bus = new FakeBroadcastBus();
    const tab = createTabPresence({ tabId: 'A', userId: 'user-1', createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    expect(bus.size()).toBe(1);

    window.dispatchEvent(pageEvent('pagehide', true));
    expect(bus.size()).toBe(0);

    window.dispatchEvent(pageEvent('pageshow', true));
    expect(bus.size()).toBe(1);

    tab.stop();
    expect(bus.size()).toBe(0);
  });

  it('stays off the bus after a non-persisted pageshow, and an explicit stop is final', () => {
    const bus = new FakeBroadcastBus();
    const tab = createTabPresence({ tabId: 'A', userId: 'user-1', createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    window.dispatchEvent(pageEvent('pagehide', true));
    window.dispatchEvent(pageEvent('pageshow', false));
    expect(bus.size()).toBe(0);

    tab.stop();
    window.dispatchEvent(pageEvent('pageshow', true));
    expect(bus.size()).toBe(0);
  });
});
