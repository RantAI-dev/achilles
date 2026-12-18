import { registerStoreReset } from '../../store/resetRegistry';
import type { RequestRecord, RequestStoreApi, RequestStoreState } from './requestsTypes';
import type { TaskProject, Team, UserProfile } from '../../types/achilles';

const SEED_AT = 'Today, 09:15';

function seedRecords(input: {
  users: UserProfile[];
  teams: Team[];
  projects: TaskProject[];
}): RequestRecord[] {
  const { users, teams, projects } = input;
  const person = (name: string) => users.find((u) => u.name === name);
  const hannah = person('Hannah Brooks');
  const david = person('David Kim');
  const product = teams.find((t) => t.name === 'Product & Design');
  const engineering = teams.find((t) => t.name === 'Engineering');
  const enterprise = projects.find((p) => p.name === 'Enterprise Pilot');
  const q4Launch = projects.find((p) => p.name === 'Q4 Launch');
  const rows: RequestRecord[] = [];

  if (hannah && product && enterprise && enterprise.status !== 'archived') {
    rows.push({
      id: 'req-seed-comparison',
      code: 'REQ-2026-001',
      service: 'work',
      title: 'Create a comparison sheet',
      summary: 'Summarize annual and monthly terms for the Enterprise Pilot.',
      reporterId: hannah.id,
      submittedAt: SEED_AT,
      projectId: enterprise.id,
      teamId: product.id,
      formVersion: 1,
      version: 1,
      decision: 'pending',
      history: [
        {
          id: 'req-seed-comparison-submitted',
          at: SEED_AT,
          actorId: hannah.id,
          kind: 'submitted',
          summary: 'Submitted to Product & Design intake.',
          version: 1,
        },
      ],
    });
  }

  if (david && engineering && q4Launch && q4Launch.status !== 'archived') {
    rows.push({
      id: 'req-seed-webinar',
      code: 'REQ-2026-002',
      service: 'work',
      title: 'Track webinar conversions',
      summary: 'Link demo requests to the partner campaign in Base.',
      reporterId: david.id,
      submittedAt: SEED_AT,
      projectId: q4Launch.id,
      teamId: engineering.id,
      formVersion: 1,
      version: 1,
      decision: 'pending',
      history: [
        {
          id: 'req-seed-webinar-submitted',
          at: SEED_AT,
          actorId: david.id,
          kind: 'submitted',
          summary: 'Submitted to Engineering intake.',
          version: 1,
        },
      ],
    });
  }

  return rows;
}

export function createRequestStore(records: RequestRecord[] = []): RequestStoreApi {
  const listeners = new Set<() => void>();
  let state: RequestStoreState = { records, receipts: {}, seq: 3 };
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
      listeners.forEach((listener) => listener());
    },
  };
}

// Requests are shared by every persona in a demo session, unlike personal pins or drafts. The
// store is keyed by the organization snapshot object: switching persona keeps the same snapshot
// and keeps the queue, while a demo reset loads a fresh snapshot and therefore starts clean.
const sessions = new WeakMap<object, Map<string, RequestStoreApi>>();
const resetListeners = new Set<() => void>();

registerStoreReset(() => {
  resetListeners.forEach((notify) => notify());
});

export function subscribeRequestReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export function sessionRequestStore(
  provider: object,
  scope: string,
  seed: () => { users: UserProfile[]; teams: Team[]; projects: TaskProject[] }
): RequestStoreApi {
  let scopes = sessions.get(provider);
  if (!scopes) {
    scopes = new Map();
    sessions.set(provider, scopes);
  }
  let store = scopes.get(scope);
  if (!store) {
    store = createRequestStore(seedRecords(seed()));
    scopes.set(scope, store);
  }
  return store;
}
