import type {
  ApprovalRequest,
  ModuleId,
  TaskItem,
  TaskPriority,
  TaskStatus,
  UserProfile,
} from '../../types/achilles';

export type RequestService = 'work' | 'purchase' | 'leave' | 'access' | 'feedback';
export type RequestKind = 'triage' | 'approval' | 'feedback';

export type RequestDecision =
  | 'pending'
  | 'changes_requested'
  | 'needs_info'
  | 'accepted'
  | 'declined'
  | 'duplicate'
  | 'approved'
  | 'rejected'
  | 'routed';

export type RequestFulfillmentStatus = 'none' | 'pending' | 'in_progress' | 'resolved';

export interface ServiceMeta {
  id: RequestService;
  label: string;
  shortLabel: string;
  description: string;
  destination: string;
}

export const SERVICE_META: Record<RequestService, ServiceMeta> = {
  work: {
    id: 'work',
    label: 'Request work',
    shortLabel: 'Work request',
    description: 'Send to a team for review and assignment.',
    destination: 'Team intake',
  },
  purchase: {
    id: 'purchase',
    label: 'Purchase equipment',
    shortLabel: 'Purchase',
    description: 'Finance decides. Operations handles approved purchases.',
    destination: 'Finance & Operations',
  },
  leave: {
    id: 'leave',
    label: 'Time off',
    shortLabel: 'Time off',
    description: 'Manager approval only. No delivery task.',
    destination: 'Direct manager',
  },
  access: {
    id: 'access',
    label: 'System access',
    shortLabel: 'Access',
    description: 'Manager approval, then IT fulfillment.',
    destination: 'Manager, then IT',
  },
  feedback: {
    id: 'feedback',
    label: 'Product feedback',
    shortLabel: 'Feedback',
    description: 'Send evidence to Product Discovery.',
    destination: 'Product Discovery',
  },
};

export const CATALOG_SERVICES: readonly RequestService[] = [
  'work',
  'purchase',
  'leave',
  'access',
  'feedback',
];

export interface RequestSource {
  label: string;
  module?: ModuleId;
  entityId?: string;
}

export interface RequestReviewRequest {
  kind: 'changes' | 'info';
  reason: string;
  actorId: string;
  at: string;
  version: number;
}

export type RequestHistoryKind =
  | 'submitted'
  | 'revised'
  | 'changes_requested'
  | 'info_requested'
  | 'approved'
  | 'rejected'
  | 'accepted'
  | 'declined'
  | 'duplicate'
  | 'reassigned'
  | 'routed'
  | 'fulfillment_started'
  | 'fulfillment_confirmed'
  | 'fulfillment_failed';

export interface RequestHistoryEntry {
  id: string;
  at: string;
  actorId: string;
  kind: RequestHistoryKind;
  summary: string;
  version: number;
}

export interface RequestFulfillmentRecord {
  status: RequestFulfillmentStatus;
  taskId?: string;
  attempts: number;
  error?: string;
}

export interface RequestRecord {
  id: string;
  code: string;
  service: RequestService;
  title: string;
  summary: string;
  amount?: string;
  reporterId: string;
  submittedAt: string;
  projectId: string | null;
  teamId: string | null;
  productKey?: string | null;
  productLabel?: string;
  source?: RequestSource;
  approvalId?: string;
  formVersion: number;
  version: number;
  decision: RequestDecision;
  reason?: string;
  assigneeId?: string;
  priority?: TaskPriority;
  resultItemId?: string;
  duplicateOfId?: string;
  reviewRequest?: RequestReviewRequest | null;
  fulfillment?: RequestFulfillmentRecord;
  history: RequestHistoryEntry[];
}

export interface OperationReceipt {
  ok: boolean;
  requestId?: string;
  resultItemId?: string;
  error?: string;
}

export interface RequestOperationResult {
  ok: boolean;
  requestId?: string;
  resultItemId?: string;
  error?: string;
  replayed?: boolean;
}

export interface RequestFulfillmentView {
  required: boolean;
  status: RequestFulfillmentStatus;
  taskId?: string;
  taskKey?: string;
  taskTitle?: string;
  taskStatus?: TaskStatus;
  destinationLabel: string;
  error?: string;
}

export interface RequestView {
  id: string;
  code: string;
  service: RequestService;
  kind: RequestKind;
  title: string;
  summary: string;
  amount?: string;
  reporterId: string;
  submittedAt: string;
  projectId: string | null;
  teamId: string | null;
  productKey?: string | null;
  productLabel?: string;
  source?: RequestSource;
  approvalId?: string;
  approval: ApprovalRequest | null;
  version: number;
  decision: RequestDecision;
  reason?: string;
  assigneeId?: string;
  priority?: TaskPriority;
  resultItemId?: string;
  duplicateOfId?: string;
  fulfillment: RequestFulfillmentView;
  resultProgress: 'none' | 'in_progress' | 'resolved';
  resultTask: TaskItem | null;
  resultTaskAccessible: boolean;
  duplicateTask: TaskItem | null;
  duplicateTaskAccessible: boolean;
  history: RequestHistoryEntry[];
  currentApproverId?: string;
  inFocus: boolean;
  canTriage: boolean;
  canDecide: boolean;
  isReporter: boolean;
  canRevise: boolean;
  canRetryFulfillment: boolean;
  canConfirmFulfillment: boolean;
}

export interface RequestQueueSection {
  id: string;
  title: string;
  items: RequestView[];
}

export interface SubmitRequestInput {
  service: RequestService;
  title: string;
  summary: string;
  amount?: string;
  projectId?: string | null;
  teamId?: string | null;
  productKey?: string | null;
  productLabel?: string;
  source?: RequestSource;
  clientRequestId?: string;
  formVersion?: number;
}

export interface TriagePayload {
  projectId?: string | null;
  teamId?: string | null;
  assigneeId?: string;
  priority?: TaskPriority;
  reason?: string;
  duplicateOfId?: string;
}

export interface RequestsHost {
  actor: UserProfile;
  actorId: string;
  guest: boolean;
  canWrite: boolean;
  approvals: ApprovalRequest[];
  users: UserProfile[];
  teams: import('../../types/achilles').Team[];
  projects: import('../../types/achilles').TaskProject[];
  tasks: TaskItem[];
  addTask: (input: {
    parentId?: string;
    workType?: string;
    customFields?: Record<string, string>;
    acceptance?: string;
    publishDate?: string;
    repeat?: TaskItem['repeat'];
    title: string;
    issueType?: TaskItem['issueType'];
    dueDate?: string;
    startDate?: string;
    priority?: TaskPriority;
    status?: TaskStatus;
    storyPoints?: number;
    labels?: string[];
    sprintId?: string;
    epicId?: string;
    blockedByKey?: string;
    reporterId?: string;
    projectId?: string;
    assigneeId?: string;
    teamId?: string;
    notes?: string;
    sourceType?: TaskItem['sourceType'];
    sourceLabel?: string;
    sourceModule?: ModuleId;
    sourceEntityId?: string;
    stepsToReproduce?: string;
    environment?: string;
  }) => string;
  updateTask: (taskId: string, patch: Partial<Omit<TaskItem, 'id'>>) => boolean;
  decideApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    note?: string
  ) => void;
  createApprovalRequest: (input: {
    title: string;
    category: ApprovalRequest['category'];
    amount?: string;
    summary: string;
  }) => ApprovalRequest | null;
  showToast: (
    title: string,
    description?: string,
    tone?: 'info' | 'success' | 'ai'
  ) => void;
  notify: (draft: {
    recipientId: string;
    kind: string;
    actorId?: string | null;
    target: { type: string; id: string; parentId?: string | null };
    preview?: string | null;
  }) => void;
  store: RequestStoreApi;
}

export interface RequestStoreState {
  records: RequestRecord[];
  receipts: Record<string, OperationReceipt>;
  seq: number;
}

export interface RequestStoreApi {
  subscribe: (listener: () => void) => () => void;
  snapshot: () => RequestStoreState;
  patch: (change: Partial<RequestStoreState>) => void;
}


export interface RequestsOperations {
  submitService: (input: SubmitRequestInput) => RequestOperationResult;
  decideApproval: (
    requestId: string,
    decision: 'approve' | 'reject',
    opts?: { reason?: string; receiptKey?: string }
  ) => RequestOperationResult;
  requestChanges: (
    requestId: string,
    reason: string,
    receiptKey?: string
  ) => RequestOperationResult;
  reviseRequest: (
    requestId: string,
    patch: { title?: string; summary?: string; amount?: string },
    note: string,
    receiptKey?: string
  ) => RequestOperationResult;
  triage: (
    requestId: string,
    action: 'accept' | 'decline' | 'duplicate' | 'reassign' | 'request_info',
    payload: TriagePayload,
    receiptKey?: string
  ) => RequestOperationResult;
  retryFulfillment: (requestId: string, receiptKey?: string) => RequestOperationResult;
  confirmFulfillment: (requestId: string) => RequestOperationResult;
}
