import { errorResponse, escapeJsonPointer, type FieldError, fieldError, readJsonObject, rejectBody } from '../../http';
import type { RequestContext } from '../../handlers/auth';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export type ReadBody = { ok: true; body: Record<string, unknown> } | { ok: false; response: Response };

export async function readJsonBody(ctx: RequestContext): Promise<ReadBody> {
  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return { ok: false, response: rejected };
  const body = await readJsonObject(ctx.init.body);
  if (!body) return { ok: false, response: errorResponse('invalid_request', ctx.requestId) };
  return { ok: true, body };
}

function unknownAt(obj: Record<string, unknown>, allowed: ReadonlySet<string>, prefix: string, errors: FieldError[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const pointer = prefix === '' ? `/${escapeJsonPointer(key)}` : `${prefix}/${escapeJsonPointer(key)}`;
      errors.push(fieldError(pointer, 'unknown_field', `Unknown field "${key}".`));
    }
  }
}

function missing(errors: FieldError[], field: string, label: string): void {
  errors.push(fieldError(field, 'required', `${label} is required.`));
}

function wrongType(errors: FieldError[], field: string, label: string, type: string): void {
  errors.push(fieldError(field, 'invalid_type', `${label} must be ${type}.`));
}

function requiredString(obj: Record<string, unknown>, key: string, errors: FieldError[], prefix = ''): string {
  const field = `${prefix}/${key}`;
  if (!(key in obj)) {
    missing(errors, field, key);
    return '';
  }
  const value = obj[key];
  if (typeof value !== 'string') {
    wrongType(errors, field, key, 'a string');
    return '';
  }
  return value;
}

function optionalNullableString(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  prefix = '',
): string | null {
  const field = `${prefix}/${key}`;
  if (!(key in obj) || obj[key] === null) return null;
  if (typeof obj[key] !== 'string') {
    wrongType(errors, field, key, 'a string or null');
    return null;
  }
  return obj[key] as string;
}

function optionalString(obj: Record<string, unknown>, key: string, fallback: string, errors: FieldError[]): string {
  if (!(key in obj)) return fallback;
  if (typeof obj[key] !== 'string') {
    wrongType(errors, `/${key}`, key, 'a string');
    return fallback;
  }
  return obj[key] as string;
}

function stringArray(obj: Record<string, unknown>, key: string, errors: FieldError[], required: boolean, fallback: string[] = []): string[] {
  if (!(key in obj)) {
    if (required) missing(errors, `/${key}`, key);
    return fallback;
  }
  const value = obj[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    wrongType(errors, `/${key}`, key, 'an array of strings');
    return fallback;
  }
  return [...(value as string[])];
}

function requiredInteger(obj: Record<string, unknown>, key: string, errors: FieldError[], prefix = ''): number {
  const field = `${prefix}/${key}`;
  if (!(key in obj)) {
    missing(errors, field, key);
    return 0;
  }
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    wrongType(errors, field, key, 'an integer');
    return 0;
  }
  return value;
}

function optionalNullableInteger(obj: Record<string, unknown>, key: string, errors: FieldError[]): number | null {
  const field = `/${key}`;
  if (!(key in obj) || obj[key] === null) return null;
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    wrongType(errors, field, key, 'an integer or null');
    return null;
  }
  return value;
}

export interface NewWorkItemInput {
  title: string;
  typeKey: string;
  projectId: string | null;
  teamId: string | null;
  parentId: string | null;
  assigneeId: string | null;
  priority: string;
  startOn: string | null;
  dueOn: string | null;
  publishOn: string | null;
  productIds: string[];
  featureIds: string[];
  fieldValues: Record<string, unknown>;
  description: string;
  acceptance: string;
  labels: string[];
  checklist: string[];
  imageBlobIds: string[];
}

const NEW_ITEM_KEYS = new Set([
  'title', 'typeKey', 'projectId', 'teamId', 'parentId', 'assigneeId', 'priority', 'startOn',
  'dueOn', 'publishOn', 'productIds', 'featureIds', 'fieldValues', 'description', 'acceptance',
  'labels', 'checklist', 'imageBlobIds',
]);

export function parseNewWorkItem(obj: Record<string, unknown>): { ok: true; value: NewWorkItemInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, NEW_ITEM_KEYS, '', errors);
  const title = requiredString(obj, 'title', errors);
  const typeKey = requiredString(obj, 'typeKey', errors);
  const assigneeId = optionalNullableString(obj, 'assigneeId', errors);
  const projectId = optionalNullableString(obj, 'projectId', errors);
  const teamId = optionalNullableString(obj, 'teamId', errors);
  const parentId = optionalNullableString(obj, 'parentId', errors);
  const startOn = optionalNullableString(obj, 'startOn', errors);
  const dueOn = optionalNullableString(obj, 'dueOn', errors);
  const publishOn = optionalNullableString(obj, 'publishOn', errors);
  const priority = optionalString(obj, 'priority', 'medium', errors);
  const description = optionalString(obj, 'description', '', errors);
  const acceptance = optionalString(obj, 'acceptance', '', errors);
  const productIds = stringArray(obj, 'productIds', errors, false);
  const featureIds = stringArray(obj, 'featureIds', errors, false);
  const labels = stringArray(obj, 'labels', errors, false);
  const checklist = stringArray(obj, 'checklist', errors, false);
  const imageBlobIds = stringArray(obj, 'imageBlobIds', errors, false);
  let fieldValues: Record<string, unknown> = {};
  if ('fieldValues' in obj) {
    if (!isRecord(obj.fieldValues)) wrongType(errors, '/fieldValues', 'fieldValues', 'an object');
    else fieldValues = { ...obj.fieldValues };
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title, typeKey, projectId, teamId, parentId, assigneeId, priority, startOn, dueOn,
      publishOn, productIds, featureIds, fieldValues, description, acceptance, labels, checklist,
      imageBlobIds,
    },
  };
}

export interface WorkItemChangesInput {
  title?: string;
  description?: string;
  acceptance?: string;
  priority?: string;
  assigneeId?: string | null;
  assigneeIdPresent: boolean;
  teamId?: string | null;
  teamIdPresent: boolean;
  startOn?: string | null;
  startOnPresent: boolean;
  dueOn?: string | null;
  dueOnPresent: boolean;
  publishOn?: string | null;
  publishOnPresent: boolean;
  publishedAt?: string | null;
  publishedAtPresent: boolean;
  labels?: string[];
  fieldValues?: Record<string, unknown>;
  isArchived?: boolean;
}

const CHANGE_KEYS = new Set([
  'title', 'description', 'acceptance', 'priority', 'assigneeId', 'teamId', 'startOn',
  'dueOn', 'publishOn', 'publishedAt', 'labels', 'fieldValues', 'isArchived',
]);

export function emptyChanges(): WorkItemChangesInput {
  return {
    assigneeIdPresent: false,
    teamIdPresent: false,
    startOnPresent: false,
    dueOnPresent: false,
    publishOnPresent: false,
    publishedAtPresent: false,
  };
}

export function parseChanges(value: unknown, prefix: string, errors: FieldError[]): WorkItemChangesInput {
  const changes = emptyChanges();
  if (!isRecord(value)) {
    wrongType(errors, prefix, 'changes', 'an object');
    return changes;
  }
  unknownAt(value, CHANGE_KEYS, prefix, errors);
  for (const key of ['title', 'description', 'acceptance', 'priority'] as const) {
    if (key in value && value[key] !== null) {
      if (typeof value[key] !== 'string') wrongType(errors, `${prefix}/${key}`, key, 'a string');
      else changes[key] = value[key] as string;
    }
  }
  const presentFields = ['assigneeId', 'teamId', 'startOn', 'dueOn', 'publishOn', 'publishedAt'] as const;
  for (const key of presentFields) {
    if (!(key in value)) continue;
    const raw = value[key];
    if (raw !== null && typeof raw !== 'string') {
      wrongType(errors, `${prefix}/${key}`, key, 'a string or null');
      continue;
    }
    changes[`${key}Present`] = true;
    changes[key] = raw as string | null;
  }
  if ('labels' in value && value.labels !== null) {
    const raw = value.labels;
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
      wrongType(errors, `${prefix}/labels`, 'labels', 'an array of strings');
    } else {
      changes.labels = [...(raw as string[])];
    }
  }
  if ('fieldValues' in value && value.fieldValues !== null) {
    if (!isRecord(value.fieldValues)) wrongType(errors, `${prefix}/fieldValues`, 'fieldValues', 'an object');
    else changes.fieldValues = { ...value.fieldValues };
  }
  if ('isArchived' in value && value.isArchived !== null) {
    if (typeof value.isArchived !== 'boolean') wrongType(errors, `${prefix}/isArchived`, 'isArchived', 'a boolean');
    else changes.isArchived = value.isArchived;
  }
  return changes;
}

export function changesEmpty(changes: WorkItemChangesInput): boolean {
  return (
    changes.title === undefined &&
    changes.description === undefined &&
    changes.acceptance === undefined &&
    changes.priority === undefined &&
    !changes.assigneeIdPresent &&
    !changes.teamIdPresent &&
    !changes.startOnPresent &&
    !changes.dueOnPresent &&
    !changes.publishOnPresent &&
    !changes.publishedAtPresent &&
    changes.labels === undefined &&
    changes.fieldValues === undefined &&
    changes.isArchived === undefined
  );
}

const PATCH_ITEM_KEYS = new Set(['expectedVersion', 'changes']);

export interface PatchWorkItemInput {
  expectedVersion: number;
  changes: WorkItemChangesInput;
}

export function parsePatchWorkItem(obj: Record<string, unknown>): { ok: true; value: PatchWorkItemInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, PATCH_ITEM_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  let changes = emptyChanges();
  if (!('changes' in obj)) missing(errors, '/changes', 'changes');
  else changes = parseChanges(obj.changes, '/changes', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, changes } };
}

const MOVE_KEYS = new Set(['expectedVersion', 'projectId', 'teamId']);
export interface MoveWorkItemInput {
  expectedVersion: number;
  projectId: string | null;
  teamId: string | null;
}

export function parseMoveWorkItem(obj: Record<string, unknown>): { ok: true; value: MoveWorkItemInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, MOVE_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const projectId = optionalNullableString(obj, 'projectId', errors);
  const teamId = optionalNullableString(obj, 'teamId', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, projectId, teamId } };
}

const REPARENT_KEYS = new Set(['expectedVersion', 'parentId']);
export interface ReparentWorkItemInput {
  expectedVersion: number;
  parentId: string | null;
}

export function parseReparentWorkItem(obj: Record<string, unknown>): { ok: true; value: ReparentWorkItemInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, REPARENT_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const parentId = optionalNullableString(obj, 'parentId', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, parentId } };
}

const TRANSITION_KEYS = new Set(['expectedVersion', 'category', 'reason']);
export interface TransitionWorkItemInput {
  expectedVersion: number;
  category: string;
  reason: string | null;
}

export function parseTransitionWorkItem(obj: Record<string, unknown>): { ok: true; value: TransitionWorkItemInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, TRANSITION_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const category = requiredString(obj, 'category', errors);
  const reason = optionalNullableString(obj, 'reason', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, category, reason } };
}

const LINKS_KEYS = new Set(['expectedVersion', 'productIds', 'featureIds', 'blockedByIds', 'relatedIds', 'duplicateOfId']);
export interface ReplaceWorkLinksInput {
  expectedVersion: number;
  productIds: string[];
  featureIds: string[];
  blockedByIds: string[];
  relatedIds: string[];
  duplicateOfId: string | null;
}

export function parseReplaceWorkLinks(obj: Record<string, unknown>): { ok: true; value: ReplaceWorkLinksInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, LINKS_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const productIds = stringArray(obj, 'productIds', errors, true);
  const featureIds = stringArray(obj, 'featureIds', errors, true);
  const blockedByIds = stringArray(obj, 'blockedByIds', errors, true);
  const relatedIds = stringArray(obj, 'relatedIds', errors, true);
  const duplicateOfId = optionalNullableString(obj, 'duplicateOfId', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, productIds, featureIds, blockedByIds, relatedIds, duplicateOfId } };
}

const BULK_KEYS = new Set(['targets', 'changes']);
export interface BulkEditInput {
  targets: Array<{ id: string; expectedVersion: number }>;
  changes: WorkItemChangesInput;
}

export function parseBulkEdit(obj: Record<string, unknown>): { ok: true; value: BulkEditInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, BULK_KEYS, '', errors);
  const targets: Array<{ id: string; expectedVersion: number }> = [];
  if (!('targets' in obj)) missing(errors, '/targets', 'targets');
  else if (!Array.isArray(obj.targets)) wrongType(errors, '/targets', 'targets', 'an array');
  else {
    obj.targets.forEach((raw, index) => {
      const prefix = `/targets/${index}`;
      if (!isRecord(raw)) {
        wrongType(errors, prefix, 'target', 'an object');
        return;
      }
      unknownAt(raw, new Set(['id', 'expectedVersion']), prefix, errors);
      const id = requiredString(raw, 'id', errors, prefix);
      const expectedVersion = requiredInteger(raw, 'expectedVersion', errors, prefix);
      targets.push({ id, expectedVersion });
    });
  }
  let changes = emptyChanges();
  if (!('changes' in obj)) missing(errors, '/changes', 'changes');
  else changes = parseChanges(obj.changes, '/changes', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { targets, changes } };
}

const CHECKLIST_ADD_KEYS = new Set(['expectedVersion', 'text']);
export interface NewChecklistEntryInput {
  expectedVersion: number;
  text: string;
}

export function parseNewChecklistEntry(obj: Record<string, unknown>): { ok: true; value: NewChecklistEntryInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, CHECKLIST_ADD_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const text = requiredString(obj, 'text', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion, text } };
}

const CHECKLIST_PATCH_KEYS = new Set(['expectedVersion', 'text', 'isDone']);
export interface PatchChecklistEntryInput {
  expectedVersion: number;
  text?: string;
  isDone?: boolean;
}

export function parsePatchChecklistEntry(obj: Record<string, unknown>): { ok: true; value: PatchChecklistEntryInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, CHECKLIST_PATCH_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const result: PatchChecklistEntryInput = { expectedVersion };
  if ('text' in obj && obj.text !== null) {
    if (typeof obj.text !== 'string') wrongType(errors, '/text', 'text', 'a string');
    else result.text = obj.text;
  }
  if ('isDone' in obj && obj.isDone !== null) {
    if (typeof obj.isDone !== 'boolean') wrongType(errors, '/isDone', 'isDone', 'a boolean');
    else result.isDone = obj.isDone;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: result };
}

const PROMOTE_KEYS = new Set(['expectedVersion']);
export interface PromoteChecklistInput {
  expectedVersion: number | null;
}

export function parsePromoteObject(obj: Record<string, unknown>): { ok: true; value: PromoteChecklistInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, PROMOTE_KEYS, '', errors);
  const expectedVersion = optionalNullableInteger(obj, 'expectedVersion', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion } };
}

const COMMENT_KEYS = new Set(['body', 'replyToId', 'attachmentIds', 'mentionIds']);
export interface NewWorkCommentInput {
  body: string;
  replyToId: string | null;
  attachmentIds: string[];
  mentionIds: string[];
}

export function parseNewWorkComment(obj: Record<string, unknown>): { ok: true; value: NewWorkCommentInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, COMMENT_KEYS, '', errors);
  const body = requiredString(obj, 'body', errors);
  const replyToId = optionalNullableString(obj, 'replyToId', errors);
  const attachmentIds = stringArray(obj, 'attachmentIds', errors, false);
  const mentionIds = stringArray(obj, 'mentionIds', errors, false);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { body, replyToId, attachmentIds, mentionIds } };
}

const WATCHERS_KEYS = new Set(['userIds']);
export function parseReplaceWatchers(obj: Record<string, unknown>): { ok: true; value: { userIds: string[] } } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, WATCHERS_KEYS, '', errors);
  const userIds = stringArray(obj, 'userIds', errors, true);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { userIds } };
}

const VIEW_KEYS = new Set(['name', 'filters', 'sort', 'layout', 'groupBy', 'columns']);
export interface NewWorkViewInput {
  name: string;
  filters: Record<string, unknown>;
  sort: string;
  layout: string;
  groupBy: string | null;
  columns: string[];
}

export function parseNewWorkView(obj: Record<string, unknown>): { ok: true; value: NewWorkViewInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, VIEW_KEYS, '', errors);
  const name = requiredString(obj, 'name', errors);
  const sort = optionalString(obj, 'sort', 'dueOn', errors);
  const layout = optionalString(obj, 'layout', 'list', errors);
  const groupBy = optionalNullableString(obj, 'groupBy', errors);
  const columns = stringArray(obj, 'columns', errors, false);
  let filters: Record<string, unknown> = {};
  if ('filters' in obj) {
    if (!isRecord(obj.filters)) wrongType(errors, '/filters', 'filters', 'an object');
    else filters = { ...obj.filters };
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { name, filters, sort, layout, groupBy, columns } };
}

const VIEW_PATCH_KEYS = new Set(['expectedVersion', 'name', 'filters', 'sort', 'layout', 'groupBy', 'columns']);
export interface PatchWorkViewInput {
  expectedVersion: number;
  name?: string;
  filters?: Record<string, unknown>;
  sort?: string;
  layout?: string;
  groupByPresent: boolean;
  groupBy?: string | null;
  columns?: string[];
}

export function parsePatchWorkView(obj: Record<string, unknown>): { ok: true; value: PatchWorkViewInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  unknownAt(obj, VIEW_PATCH_KEYS, '', errors);
  const expectedVersion = requiredInteger(obj, 'expectedVersion', errors);
  const result: PatchWorkViewInput = { expectedVersion, groupByPresent: false };
  for (const key of ['name', 'sort', 'layout'] as const) {
    if (key in obj && obj[key] !== null) {
      if (typeof obj[key] !== 'string') wrongType(errors, `/${key}`, key, 'a string');
      else result[key] = obj[key] as string;
    }
  }
  if ('filters' in obj && obj.filters !== null) {
    if (!isRecord(obj.filters)) wrongType(errors, '/filters', 'filters', 'an object');
    else result.filters = { ...obj.filters };
  }
  if ('groupBy' in obj) {
    if (obj.groupBy !== null && typeof obj.groupBy !== 'string') {
      wrongType(errors, '/groupBy', 'groupBy', 'a string or null');
    } else {
      result.groupByPresent = true;
      result.groupBy = obj.groupBy as string | null;
    }
  }
  if ('columns' in obj && obj.columns !== null) {
    if (!Array.isArray(obj.columns) || obj.columns.some((item) => typeof item !== 'string')) {
      wrongType(errors, '/columns', 'columns', 'an array of strings');
    } else {
      result.columns = [...(obj.columns as string[])];
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: result };
}
