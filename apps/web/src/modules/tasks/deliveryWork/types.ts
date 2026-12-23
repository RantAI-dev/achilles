import type { TaskItem, TaskIssueType, TaskPriority, TaskStatus } from '../../../types/achilles';

/** Work item fields the delivery surfaces read, including fields added by sibling modules. */
export type WorkItem = TaskItem & {
  teamId?: string;
  parentId?: string;
  estimateHours?: number;
  publishDate?: string;
  archived?: boolean;
};

export type DeliveryStatus = 'active' | 'accepted' | 'archived';
export type RiskLevel = 'Low' | 'Medium' | 'High';
export type Currency = 'USD' | 'IDR' | 'SGD';
export type ProjectTemplateId = 'blank' | 'campaign' | 'onboarding' | 'product';
export type DeliveryTab = 'overview' | 'work' | 'timeline' | 'scope' | 'controls' | 'results';
export type PortfolioTab = 'projects' | 'objectives' | 'workload';

export interface BudgetState {
  currency: Currency;
  budget: number;
  spent: number;
  committed: number;
}

export interface TargetChange {
  id: string;
  from: string;
  to: string;
  reason: string;
  actorId: string;
  at: string;
}

export interface Milestone {
  id: string;
  title: string;
  date: string;
  done: boolean;
  required: boolean;
}

export interface ManualRisk {
  id: string;
  title: string;
  ownerId: string;
  severity: RiskLevel;
  mitigation: string;
  targetDate: string;
  resolved: boolean;
  resolutionNote: string;
  createdBy: string;
  createdAt: string;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface OutcomeObservation {
  id: string;
  actual: number;
  source: string;
  learning: string;
  observedOn: string;
  actorId: string;
  at: string;
}

export interface OutcomeState {
  label: string;
  unit: '%' | 'count';
  baseline: number;
  target: number;
  actual: number | null;
  reviewDate: string;
  source: string;
  learning: string;
  ownerId: string;
  observations: OutcomeObservation[];
}

export type HandoverStatus = 'none' | 'submitted' | 'returned' | 'accepted';

export interface HandoverEvent {
  id: string;
  at: string;
  actorId: string;
  action: string;
  note: string;
}

export interface HandoverState {
  status: HandoverStatus;
  receiverId: string;
  packageSummary: string;
  evidence: string;
  residualRiskAccepted: boolean;
  releaseConfirmed: boolean;
  submittedBy?: string;
  submittedAt?: string;
  decidedBy?: string;
  decidedAt?: string;
  resultSummary?: string;
  history: HandoverEvent[];
}

export type ApprovalStatus = 'pending' | 'changes_requested' | 'approved' | 'rejected';

export interface ApprovalEvent {
  id: string;
  at: string;
  actorId: string;
  action: string;
  version: number;
  note: string;
  ignored?: boolean;
}

export interface ApprovalState {
  status: ApprovalStatus;
  version: number;
  reason: string;
  revisionNote: string;
  history: ApprovalEvent[];
}

export interface ItemMeta {
  teamId?: string;
  teamLabel?: string;
  publishDate?: string;
  role?: 'publish' | 'approval' | 'brief' | 'artwork' | 'content' | 'task';
}

export interface DeliveryHistoryEntry {
  id: string;
  at: string;
  actorId: string;
  action: string;
  detail: string;
}

export interface ProjectDeliveryState {
  status: DeliveryStatus;
  targetDate: string;
  originalTargetDate: string;
  targetChanges: TargetChange[];
  budget: BudgetState;
  risks: ManualRisk[];
  milestones: Milestone[];
  outcome: OutcomeState;
  handover: HandoverState;
  dependencies: Record<string, string[]>;
  approvals: Record<string, ApprovalState>;
  itemMeta: Record<string, ItemMeta>;
  history: DeliveryHistoryEntry[];
  scope: { brief?: string };
  template?: ProjectTemplateId;
  readyNotified?: Record<string, boolean>;
}

export interface TemplateTaskSpec {
  specId: string;
  projectId: string;
  title: string;
  issueType?: TaskIssueType;
  startDate?: string;
  dueDate?: string;
  priority?: TaskPriority;
  status?: TaskStatus;
  labels?: string[];
  parentSpecId?: string;
  role?: ItemMeta['role'];
  teamSpec?: string;
  assigneeId?: string;
  publishDate?: string;
}

export interface TemplatePlan {
  specs: TemplateTaskSpec[];
  dependencies: Record<string, string[]>;
  approvalSpecIds: string[];
  milestones: Omit<Milestone, 'id'>[];
  outcome: Omit<OutcomeState, 'ownerId' | 'observations'>;
}

export interface PendingTemplate {
  projectId: string;
  plan: TemplatePlan;
  createdIds: Record<string, string>;
}

export interface PendingProjectUpdate {
  id: string;
  projectId: string;
  patch: { leadId?: string };
}

export interface ProjectDeliveryBaseInput {
  projectId: string;
  projectKey?: string;
  leadId: string;
  description?: string;
  targetDate?: string;
  template?: ProjectTemplateId;
}

export type DeliveryResult<T = ProjectDeliveryState> =
  | { ok: true; value: T }
  | { ok: false; error: string; value?: T };
