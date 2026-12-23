// Where the unsent text is kept, and what comparing it with a fresh state costs.
import { afterEach, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { Transport } from '../../../api/http';
import { createBrowserDocDeps } from '../browserDeps';
import { buildRecovery } from '../recovery';
import { type DocSocket, SERVER_ORIGIN } from '../types';
import { addParagraph, ownUpdates } from './support/docs';
import { MemoryStorage } from './support/storage';

const socketStandIn: DocSocket = { onOpen: null, onMessage: null, onClose: null, send() {}, close() {} };
const names = ['localStorage', 'sessionStorage'] as const;
const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

describe('the store of the browser', () => {
  afterEach(() => {
    names.forEach((name, i) => {
      const original = originals[i];
      if (original) Object.defineProperty(globalThis, name, original);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  });

  test('belongs to the tab', () => {
    const local = new MemoryStorage();
    const session = new MemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session });
    const deps = createBrowserDocDeps({ transport: {} as Transport, openSocket: () => socketStandIn });
    deps.unsentText.save({ userId: 'ada', assetId: 'a', title: 'Plan', blocks: [], savedAt: 1 });
    expect(session.keys().length).toBe(1);
    expect(local.keys()).toEqual([]);
  });
});

describe('comparing queued changes with a fresh state', () => {
  /** How often the fresh document is read while this many changes are compared with it. */
  function readsFor(changes: number): number {
    const old = new Y.Doc();
    const updates = ownUpdates(old, SERVER_ORIGIN);
    for (let i = 0; i < changes; i += 1) addParagraph(old, `line ${i}`);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, updates[0]);
    const store = fresh.store;
    let reads = 0;
    Object.defineProperty(fresh, 'store', {
      configurable: true,
      get: () => {
        reads += 1;
        return store;
      },
    });
    expect(buildRecovery(old, updates, fresh)?.blocks.length ?? 0).toBe(changes - 1);
    return reads;
  }

  test('reads it as often for many changes as for two', () => {
    expect(readsFor(200)).toBe(readsFor(2));
  });
});
