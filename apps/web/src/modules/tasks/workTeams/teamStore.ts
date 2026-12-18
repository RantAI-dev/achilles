import { registerStoreReset } from '../../../store/resetRegistry';
import type { ContextKey, Contributor, Participation, TeamPage } from './contract';

export interface Product {
  key: ContextKey;
  name: string;
  ownerId: string;
  projectIds: string[];
}

export interface TeamState {
  products: Product[];
  links: Participation[];
  contributors: Contributor[];
  pinnedIds: string[];
  productFocus: ContextKey | null;
  page: TeamPage;
}

export function createTeamStore(initialLinks: Participation[] = []) {
  const listeners = new Set<() => void>();
  let state: TeamState = {
    products: [], links: initialLinks, contributors: [], pinnedIds: [], productFocus: null, page: null,
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => state,
    patch(change: Partial<TeamState>) {
      state = { ...state, ...change };
      listeners.forEach((listener) => listener());
    },
  };
}

export type TeamStore = ReturnType<typeof createTeamStore>;

let sessions = new WeakMap<object, Map<string, TeamStore>>();
const resetListeners = new Set<() => void>();

registerStoreReset(() => {
  sessions = new WeakMap();
  resetListeners.forEach((notify) => notify());
});

export function subscribeReset(listener: () => void) {
  resetListeners.add(listener);
  return () => { resetListeners.delete(listener); };
}

export function sessionStore(provider: object, scope: string, seed: () => Participation[]) {
  let scopes = sessions.get(provider);
  if (!scopes) {
    scopes = new Map();
    sessions.set(provider, scopes);
  }
  let store = scopes.get(scope);
  if (!store) {
    store = createTeamStore(seed());
    scopes.set(scope, store);
  }
  return store;
}
