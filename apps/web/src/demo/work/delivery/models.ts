import type { components } from '../../../api/schema.gen';
import type { WorkState } from '../state';

export type Schema = components['schemas'];
export type Concrete<T> = T extends (infer U)[]
  ? Concrete<U>[]
  : T extends object
    ? { [K in keyof T]-?: Exclude<Concrete<T[K]>, undefined> }
    : T;

export type WorkRequestRow = Concrete<Schema['WorkRequest']>;
export type RequestStepRow = Concrete<Schema['RequestStep']>;
export type WorkSprintRow = Concrete<Schema['WorkSprint']>;
export type ProjectBudgetRow = Concrete<Schema['ProjectBudget']>;
export type ProjectControls = Schema['ProjectControls'];
export type ProjectMilestoneRow = Concrete<Schema['ProjectMilestone']>;
export type ProjectTargetChangeRow = Concrete<Schema['ProjectTargetChange']>;
export type ProjectRiskRow = Concrete<Schema['ProjectRisk']>;
export type ProjectHandoverRow = Concrete<Schema['ProjectHandover']>;
export type WorkProjectRow = Concrete<Schema['WorkProject']>;
export type Money = Concrete<Schema['Money']>;
export type SprintSnapshotRow = Concrete<Schema['SprintSnapshot']>;

export type ApprovalLinkStatus = 'pending' | 'approved' | 'changes_requested' | 'declined';

export interface ApprovalLinkRecord {
  id: string;
  itemId: string;
  requestId: string;
  requestStepId: string;
  revision: number;
  status: ApprovalLinkStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkItemApprovalLink {
  id: string;
  itemId: string;
  requestId: string;
  requestNumber: string;
  requestVersion: number;
  stepId: string;
  stepName: string;
  approverId: string | null;
  revision: number;
  status: ApprovalLinkStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  version: number;
  itemVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface FulfillmentRecord {
  id: string;
  fulfillmentStepId: string;
  status: 'pending' | 'in_progress' | 'resolved' | 'cancelled';
  resultItemId: string | null;
  fulfilledBy: string | null;
  fulfilledAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  note: string;
}

export interface BudgetRecord {
  currency: string;
  budgetMinor: number;
  spentMinor: number;
  committedMinor: number;
  version: number;
  updatedAt: string;
}

export interface SprintSnapshots {
  startSnapshots: SprintSnapshotRow[];
  finishSnapshots: SprintSnapshotRow[];
}

export interface LifecycleRecord {
  archivedFromState?: string | null;
  lastReason?: string | null;
  lastActorId?: string | null;
}

export interface ReceiptRecord {
  body: string;
  status: number;
  response: unknown;
}

export interface DeliveryExtras {
  receipts: Map<string, ReceiptRecord>;
  milestones: Map<string, ProjectMilestoneRow>;
  targetChanges: Map<string, ProjectTargetChangeRow>;
  budgets: Map<string, BudgetRecord>;
  risks: Map<string, ProjectRiskRow>;
  handovers: Map<string, ProjectHandoverRow>;
  lifecycle: Map<string, LifecycleRecord>;
  fulfillments: Map<string, FulfillmentRecord>;
  snapshots: Map<string, SprintSnapshots>;
  approvalLinks: Map<string, ApprovalLinkRecord>;
}

// Delivery-only state stays beside WorkState without editing the shared prototype store.
const EXTRAS = new WeakMap<WorkState, DeliveryExtras>();

export function deliveryExtras(state: WorkState): DeliveryExtras {
  let value = EXTRAS.get(state);
  if (!value) {
    value = {
      receipts: new Map(),
      milestones: new Map(),
      targetChanges: new Map(),
      budgets: new Map(),
      risks: new Map(),
      handovers: new Map(),
      lifecycle: new Map(),
      fulfillments: new Map(),
      snapshots: new Map(),
      approvalLinks: new Map(),
    };
    EXTRAS.set(state, value);
  }
  return value;
}

export function setProjectBudgetAccess(
  state: WorkState,
  projectId: string,
  userId: string,
  canManage: boolean
): void {
  const access = state.budgetGrants;
  let project = access.get(projectId);
  if (!project) {
    project = new Map();
    access.set(projectId, project);
  }
  project.set(userId, canManage ? 'manage' : 'read');
}
