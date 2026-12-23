import type { RequestStep, WorkRequest } from '../../../api/clients/work/delivery';

export type RequestService = 'work' | 'purchase' | 'leave' | 'access' | 'feedback';
export type ServiceKey = RequestService | 'other';

export interface ServiceMeta {
  id: ServiceKey;
  label: string;
  shortLabel: string;
  description: string;
  apiServiceId: string | null;
  stepName: string | null;
  destination: string;
}

export const SERVICE_META: Record<ServiceKey, ServiceMeta> = {
  work: {
    id: 'work',
    label: 'Request work',
    shortLabel: 'Work request',
    description: 'Send to a team for review and assignment.',
    apiServiceId: 'work_request',
    stepName: null,
    destination: 'Team intake',
  },
  purchase: {
    id: 'purchase',
    label: 'Purchase equipment',
    shortLabel: 'Purchase',
    description: 'Finance decides. Operations handles approved purchases.',
    apiServiceId: 'purchase_equipment',
    stepName: 'Finance approval',
    destination: 'Finance & Operations',
  },
  leave: {
    id: 'leave',
    label: 'Time off',
    shortLabel: 'Time off',
    description: 'Manager approval only. No delivery task.',
    apiServiceId: 'time_off',
    stepName: 'Manager approval',
    destination: 'Direct manager',
  },
  access: {
    id: 'access',
    label: 'System access',
    shortLabel: 'Access',
    description: 'Manager approval, then IT fulfillment.',
    apiServiceId: 'system_access',
    stepName: 'Manager approval',
    destination: 'Manager, then IT',
  },
  feedback: {
    id: 'feedback',
    label: 'Product feedback',
    shortLabel: 'Feedback',
    description: 'Send evidence to Product Discovery.',
    apiServiceId: 'product_feedback',
    stepName: null,
    destination: 'Product Discovery',
  },
  other: {
    id: 'other',
    label: 'Service request',
    shortLabel: 'Request',
    description: 'A service request backed by the server.',
    apiServiceId: null,
    stepName: null,
    destination: 'Requests',
  },
};

export const CATALOG_SERVICES: readonly RequestService[] = [
  'work',
  'purchase',
  'leave',
  'access',
  'feedback',
];

export function serviceForId(serviceId: string): RequestService | null {
  switch (serviceId) {
    case 'work_request': return 'work';
    case 'purchase_equipment': return 'purchase';
    case 'time_off': return 'leave';
    case 'system_access': return 'access';
    case 'product_feedback': return 'feedback';
    default: return null;
  }
}

export function metaForServiceId(serviceId: string): ServiceMeta {
  const key = serviceForId(serviceId);
  return key ? SERVICE_META[key] : SERVICE_META.other;
}

export function isFormalService(serviceId: string): boolean {
  const service = serviceForId(serviceId);
  return service === 'purchase' || service === 'leave' || service === 'access';
}

export function hasFulfillmentTask(serviceId: string): boolean {
  const service = serviceForId(serviceId);
  return service === 'purchase' || service === 'access';
}

export function isWorkRequest(request: Pick<WorkRequest, 'serviceId'>): boolean {
  return request.serviceId === 'work_request';
}

export function normalizePriority(value: string | null | undefined): 'urgent' | 'high' | 'medium' | 'low' {
  return value === 'urgent' || value === 'high' || value === 'low' ? value : 'medium';
}

export const PRIORITY_OPTIONS = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
] as const;

export function decisionLabel(request: Pick<WorkRequest, 'serviceId' | 'decisionStatus' | 'steps' | 'revision'>): string {
  const status = request.decisionStatus;
  if (request.serviceId === 'product_feedback') {
    switch (status) {
      case 'pending': return 'Sending to Discovery';
      case 'approved': return 'Sent to Discovery';
      default: return humanize(status);
    }
  }
  if (isWorkRequest(request)) {
    switch (status) {
      case 'pending': return 'Waiting for triage';
      case 'approved': return 'Accepted';
      case 'declined': return 'Declined';
      case 'duplicate': return 'Duplicate';
      case 'changes_requested': return 'Changes requested';
      case 'routed': return 'Routed';
      default: return humanize(status);
    }
  }
  switch (status) {
    case 'pending': return request.steps.some((s) => s.revision === request.revision && s.status === 'pending')
      ? 'Waiting for approval'
      : 'Pending';
    case 'approved': return 'Approved';
    case 'declined': return 'Declined';
    case 'changes_requested': return 'Changes requested';
    case 'duplicate': return 'Duplicate';
    case 'routed': return 'Routed';
    default: return humanize(status);
  }
}

export function decisionTone(request: Pick<WorkRequest, 'serviceId' | 'decisionStatus'>): string {
  switch (request.decisionStatus) {
    case 'pending': return 'cal-tone-orange';
    case 'approved': return 'cal-tone-green';
    case 'declined': return 'cal-tone-red';
    case 'changes_requested': return 'cal-tone-orange';
    case 'duplicate': return 'cal-tone-gray';
    case 'routed': return 'cal-tone-blue';
    default: return 'cal-tone-gray';
  }
}

export function fulfillmentLabel(request: WorkRequest): { label: string; tone: string } | null {
  const status = request.fulfillmentStatus;
  if (!isFormalService(request.serviceId)) return null;
  if (request.decisionStatus !== 'approved') return null;
  switch (status) {
    case 'pending': return { label: 'Pending fulfillment', tone: 'cal-tone-orange' };
    case 'in_progress': return { label: 'In progress', tone: 'cal-tone-blue' };
    case 'resolved': return { label: 'Resolved', tone: 'cal-tone-green' };
    case 'halted': return { label: 'Halted', tone: 'cal-tone-red' };
    case 'cancelled': return { label: 'Cancelled', tone: 'cal-tone-gray' };
    default: return null;
  }
}

export function requestBadges(request: WorkRequest): Array<{ label: string; tone: string }> {
  const badges = [{ label: decisionLabel(request), tone: decisionTone(request) }];
  const fulfillment = fulfillmentLabel(request);
  if (fulfillment) badges.push(fulfillment);
  return badges;
}

export function humanize(value: string): string {
  const text = value.replace(/[_-]+/g, ' ').trim();
  if (!text) return 'Unknown';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function answerObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function answerText(answers: Record<string, unknown>, key: string): string {
  const value = answers[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

const ANSWER_LABELS: Record<string, string> = {
  productName: 'Product',
  amount: 'Amount / scope',
  dates: 'Dates / duration',
  system: 'System / access',
  days: 'Days',
  item: 'Item',
  quote: 'Quote',
  notes: 'Notes',
};

function answerValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function answerEntries(answers: unknown): Array<{ key: string; label: string; value: string }> {
  const object = answerObject(answers);
  const entries: Array<{ key: string; label: string; value: string }> = [];
  for (const [key, raw] of Object.entries(object)) {
    if (key === 'productId' && object.productName !== undefined) continue;
    const value = answerValue(raw).trim();
    if (!value) continue;
    entries.push({
      key,
      label: ANSWER_LABELS[key] ?? humanize(key.replace(/([a-z])([A-Z])/g, '$1 $2')),
      value,
    });
  }
  return entries;
}

export function answerSummary(request: WorkRequest): string {
  const entries = answerEntries(request.answers);
  if (entries.length > 0) return entries.map((e) => `${e.label}: ${e.value}`).join(' · ');
  return request.description;
}

export function revisionField(serviceId: string): { key: string; label: string; placeholder: string } | null {
  const service = serviceForId(serviceId);
  if (service === 'purchase') return { key: 'amount', label: 'Amount / scope', placeholder: 'e.g., $450 · 2 monitors' };
  if (service === 'leave') return { key: 'dates', label: 'Dates / duration', placeholder: 'e.g., Dec 14–16 · 3 days' };
  if (service === 'access') return { key: 'system', label: 'System / access', placeholder: 'e.g., GitHub repository access' };
  return null;
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function stepStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return 'Pending review';
    case 'approved': return 'Approved';
    case 'declined': return 'Declined';
    case 'changes_requested': return 'Changes requested';
    default: return humanize(status);
  }
}

export function stepStatusTone(status: string): string {
  switch (status) {
    case 'approved': return 'cal-tone-green';
    case 'declined': return 'cal-tone-red';
    case 'changes_requested': return 'cal-tone-orange';
    default: return 'cal-tone-blue';
  }
}

export function groupStepsByRevision(steps: readonly RequestStep[]): Array<{ revision: number; steps: RequestStep[] }> {
  const groups = new Map<number, RequestStep[]>();
  for (const step of [...steps].sort((a, b) => a.revision - b.revision || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const list = groups.get(step.revision) ?? [];
    list.push(step);
    groups.set(step.revision, list);
  }
  return [...groups.entries()].map(([revision, list]) => ({ revision, steps: list }));
}

export function stepAuthorityLabel(step: RequestStep): string {
  if (step.approverId) return 'Assigned approver';
  if (step.teamId) return 'Team lead review';
  return 'Authorized reviewer';
}
