import type { components } from '../../../api/schema.gen';
import type { WorkState } from '../state';

export type Schema = components['schemas'];

export interface OpportunityRecord {
  id: string;
  productId: string;
  ownerId: string;
  problem: string;
  evidenceContext: string;
  sourceSummary: string;
  priority: string;
  horizon: string;
  stage: string;
  stageReason: string;
  rank: number;
  resolvedReleaseId: string | null;
  sourceReleaseId: string | null;
  featureIds: string[];
  projectIds: string[];
  requiredItemIds: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface KeyResultRecord {
  id: string;
  goalId: string;
  title: string;
  ownerId: string;
  version: number;
}

export interface GoalRecord {
  id: string;
  title: string;
  description: string;
  periodLabel: string;
  startsOn: string;
  endsOn: string;
  ownerId: string;
  status: string;
  keyResults: KeyResultRecord[];
  productIds: string[];
  projectIds: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface InitiativeRecord {
  id: string;
  title: string;
  description: string;
  ownerId: string;
  status: string;
  goalIds: string[];
  productIds: string[];
  projectIds: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface MetricRecord {
  id: string;
  name: string;
  unit: string;
  direction: string;
  baseline: number;
  target: number;
  ownerId: string;
  windowLabel: string;
  reviewOn: string | null;
  sourceKind: string;
  sourceRef: string | null;
  featureId: string | null;
  projectId: string | null;
  keyResultId: string | null;
  releaseId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ReleaseReviewRecord {
  releaseId: string;
  actorId: string;
  releaseVersion: number;
  scopeHash: string;
  blockerCount: number;
  consumed: boolean;
}

export interface ReceiptRecord {
  hash: string;
  response: unknown;
}

export interface CatalogExtras {
  areas: Map<string, Schema['ProductArea']>;
  opportunities: Map<string, OpportunityRecord>;
  evidence: Map<string, Schema['OpportunityEvidence']>;
  goals: Map<string, GoalRecord>;
  initiatives: Map<string, InitiativeRecord>;
  metrics: Map<string, MetricRecord>;
  observations: Map<string, Schema['MetricObservation']>;
  followups: Map<string, Schema['ObservationFollowup']>;
  receipts: Map<string, ReceiptRecord>;
  releaseReviews: Map<string, ReleaseReviewRecord>;
}

const extrasByState = new WeakMap<WorkState, CatalogExtras>();

export function getExtras(state: WorkState): CatalogExtras {
  let extras = extrasByState.get(state);
  if (!extras) {
    extras = {
      areas: new Map(),
      opportunities: new Map(),
      evidence: new Map(),
      goals: new Map(),
      initiatives: new Map(),
      metrics: new Map(),
      observations: new Map(),
      followups: new Map(),
      receipts: new Map(),
      releaseReviews: new Map(),
    };
    extrasByState.set(state, extras);
  }
  return extras;
}

export function nowIso(): string {
  return new Date().toISOString();
}

let lastMs = 0;
let lastSeq = 0;

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const source = globalThis.crypto;
  if (source && typeof source.getRandomValues === 'function') {
    source.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** RFC 9562 UUIDv7 with a monotonic 12-bit sequence per millisecond, so `id` order is creation order. */
export function newId(): string {
  let ms = Date.now();
  let seq = 0;
  if (ms <= lastMs) {
    ms = lastMs;
    seq = lastSeq + 1;
    if (seq > 0xfff) {
      ms = lastMs + 1;
      seq = 0;
    }
  }
  lastMs = ms;
  lastSeq = seq;
  const random = randomBytes(10);
  const variant = random.subarray(2, 10);
  variant[0] = ((variant[0] ?? 0) & 0x3f) | 0x80;
  const hex =
    ms.toString(16).padStart(12, '0').slice(-12) +
    '7' +
    seq.toString(16).padStart(3, '0') +
    toHex(variant);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
