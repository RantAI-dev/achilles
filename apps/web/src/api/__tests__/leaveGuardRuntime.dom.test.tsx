// The app runtime hands out its loaded document sessions, and the page asks before it loses their text.
import '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import type { DocSessions } from '../../lib/docSync/sessions';
import type { ApiConfig } from '../config';
import { createAppRuntime } from '../runtime';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

function sessionsStandIn() {
  const listeners = new Set<() => void>();
  const state = { unsent: false };
  const sessions = {
    subscribe: (run: () => void) => {
      listeners.add(run);
      return () => listeners.delete(run);
    },
    needsLeaveQuestion: () => state.unsent,
    allStored: () => !state.unsent,
  } as unknown as DocSessions;
  const set = (unsent: boolean) => {
    state.unsent = unsent;
    for (const run of listeners) run();
  };
  return { sessions, set };
}

function asks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('the runtime and its document sessions', () => {
  it('names none before they are loaded, and asks before leaving once they are', async () => {
    const stand = sessionsStandIn();
    const runtime = createAppRuntime(API, null, {
      importDocSync: async () => ({ createDocSessions: () => stand.sessions }),
    });
    expect(runtime.loadedDocSessions()).toBeNull();
    await runtime.loadDocSessions();
    expect(runtime.loadedDocSessions()).toBe(stand.sessions);

    expect(asks()).toBe(false);
    stand.set(true);
    expect(asks()).toBe(true);
    stand.set(false);
    expect(asks()).toBe(false);
  });

  it('names none after a load that failed', async () => {
    const runtime = createAppRuntime(API, null, {
      importDocSync: () => Promise.reject(new Error('chunk not found')),
    });
    await expect(runtime.loadDocSessions()).rejects.toThrow('chunk not found');
    expect(runtime.loadedDocSessions()).toBeNull();
  });
});
