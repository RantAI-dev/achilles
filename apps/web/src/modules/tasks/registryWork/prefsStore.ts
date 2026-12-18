import { registerStoreReset } from '../../../store/resetRegistry';
import type { CustomWorkType, SavedView } from './types';

export interface WorkPrefsState {
  savedViews: SavedView[];
  customTypes: CustomWorkType[];
}

export interface WorkPrefsStore {
  subscribe(listener: () => void): () => void;
  snapshot(): WorkPrefsState;
  patch(change: Partial<WorkPrefsState>): void;
}

export function createPrefsStore(): WorkPrefsStore {
  const listeners = new Set<() => void>();
  let state: WorkPrefsState = { savedViews: [], customTypes: [] };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    patch(change) {
      state = { ...state, ...change };
      for (const listener of listeners) listener();
    },
  };
}

let sessions = new WeakMap<object, Map<string, WorkPrefsStore>>();
const resetListeners = new Set<() => void>();

registerStoreReset(() => {
  sessions = new WeakMap();
  for (const listener of resetListeners) listener();
});

export function subscribePrefsReset(listener: () => void) {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export function sessionPrefs(provider: object, scope: string): WorkPrefsStore {
  let scopes = sessions.get(provider);
  if (!scopes) {
    scopes = new Map();
    sessions.set(provider, scopes);
  }
  let store = scopes.get(scope);
  if (!store) {
    store = createPrefsStore();
    scopes.set(scope, store);
  }
  return store;
}
