import { act } from '@testing-library/react';

interface HistoryEntry {
  state: unknown;
  url: string;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

/**
 * An in-memory browser history. happy-dom moves at once and calls every popstate listener in one go;
 * a browser moves after the current task, and runs microtasks (React's renders too) between two
 * listeners, skipping one that was removed meanwhile. Both hide real faults, so this does as browsers do.
 */
export function installBrowserHistory(...start: Array<string | HistoryEntry>) {
  const { history } = window;
  const { pushState, replaceState, go, back, forward } = history;
  const { addEventListener, removeEventListener } = window;
  const show = (entry: HistoryEntry) => replaceState.call(history, entry.state, '', entry.url);
  const address = () => window.location.pathname + window.location.search;

  const entries = start.map((entry) => (typeof entry === 'string' ? { state: null, url: entry } : entry));
  let at = entries.length - 1;
  show(entries[at]!);

  const listeners = new Set<(event: Event) => void>();
  window.addEventListener = ((type: string, listener: (event: Event) => void, options?: boolean) => {
    if (type === 'popstate') listeners.add(listener);
    else addEventListener.call(window, type, listener, options);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((type: string, listener: (event: Event) => void, options?: boolean) => {
    if (type === 'popstate') listeners.delete(listener);
    else removeEventListener.call(window, type, listener, options);
  }) as typeof window.removeEventListener;

  const move = async (delta: number) => {
    await tick();
    const entry = entries[at + delta];
    if (!entry || delta === 0) return;
    at += delta;
    show(entry);
    const event = new PopStateEvent('popstate', { state: entry.state });
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      // React renders at once for an event of the user, which it reads here.
      Object.defineProperty(window, 'event', { value: event, configurable: true, writable: true });
      listener(event);
      Object.defineProperty(window, 'event', { value: undefined, configurable: true, writable: true });
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    }
  };
  history.pushState = (state: unknown, _unused: string, url?: string | URL | null) => {
    entries.splice(at + 1);
    replaceState.call(history, state, '', url);
    entries.push({ state, url: address() });
    at += 1;
  };
  history.replaceState = (state: unknown, _unused: string, url?: string | URL | null) => {
    replaceState.call(history, state, '', url);
    entries[at] = { state, url: address() };
  };
  history.go = (delta = 0) => void move(delta);
  history.back = () => history.go(-1);
  history.forward = () => history.go(1);

  return {
    /** How many Backs lead to the first entry. */
    depth: () => at,
    address,
    /** What a reload starts from. */
    entries: () => entries.slice(0, at + 1),
    settle,
    back: async () => {
      await move(-1);
      await settle();
    },
    forward: async () => {
      await move(1);
      await settle();
    },
    restore: () => {
      Object.assign(history, { pushState, replaceState, go, back, forward });
      Object.assign(window, { addEventListener, removeEventListener });
    },
  };
}

export type BrowserHistory = ReturnType<typeof installBrowserHistory>;
