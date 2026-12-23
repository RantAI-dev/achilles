import type { FieldError } from '../../http';
import { checkIntField, checkStringField, validateKeys } from './shared';

interface DecideWorkRequestInput {
  expectedVersion: number;
  decision: string;
  assigneeId: string | null;
  projectId: string | null;
  destinationTeamId: string | null;
  priority: string | null;
  reason: string | null;
  duplicateOfId: string | null;
}

export interface DecideServiceRequestInput {
  stepId: string;
  expectedVersion: number;
  decision: string;
  reason: string | null;
}

export interface ResubmitInput {
  expectedVersion: number;
  revisionNote: string;
  answers: unknown | null;
}

export interface FulfillInput {
  fulfillmentStepId: string;
  assigneeId: string;
  projectId: string | null;
  teamId: string | null;
  priority: string | null;
}

export interface ResolveInput {
  expectedVersion: number;
  note: string | null;
}

function nullableString(
  obj: Record<string, unknown>,
  key: string
): string | null {
  return (obj[key] as string | null | undefined) ?? null;
}

export function parseDecideWorkRequest(
  obj: Record<string, unknown>
): { ok: true; value: DecideWorkRequestInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'expectedVersion',
      'decision',
      'assigneeId',
      'projectId',
      'destinationTeamId',
      'priority',
      'reason',
      'duplicateOfId',
    ]),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'decision', errors, { required: true });
  for (const key of [
    'assigneeId',
    'projectId',
    'destinationTeamId',
    'priority',
    'reason',
    'duplicateOfId',
  ]) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      decision: obj.decision as string,
      assigneeId: nullableString(obj, 'assigneeId'),
      projectId: nullableString(obj, 'projectId'),
      destinationTeamId: nullableString(obj, 'destinationTeamId'),
      priority: nullableString(obj, 'priority'),
      reason: nullableString(obj, 'reason'),
      duplicateOfId: nullableString(obj, 'duplicateOfId'),
    },
  };
}

export function parseDecideServiceRequest(
  obj: Record<string, unknown>
): { ok: true; value: DecideServiceRequestInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['stepId', 'expectedVersion', 'decision', 'reason']),
    errors
  );
  checkStringField(obj, 'stepId', errors, { required: true });
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'decision', errors, { required: true });
  checkStringField(obj, 'reason', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      stepId: obj.stepId as string,
      expectedVersion: obj.expectedVersion as number,
      decision: obj.decision as string,
      reason: nullableString(obj, 'reason'),
    },
  };
}

export function parseResubmitInput(
  obj: Record<string, unknown>
): { ok: true; value: ResubmitInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['expectedVersion', 'revisionNote', 'answers']),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'revisionNote', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      revisionNote: obj.revisionNote as string,
      answers:
        obj.answers === undefined || obj.answers === null ? null : obj.answers,
    },
  };
}

export function parseFulfillInput(
  obj: Record<string, unknown>
): { ok: true; value: FulfillInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'fulfillmentStepId',
      'assigneeId',
      'projectId',
      'teamId',
      'priority',
    ]),
    errors
  );
  checkStringField(obj, 'fulfillmentStepId', errors, { required: true });
  checkStringField(obj, 'assigneeId', errors, { required: true });
  for (const key of ['projectId', 'teamId', 'priority']) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      fulfillmentStepId: obj.fulfillmentStepId as string,
      assigneeId: obj.assigneeId as string,
      projectId: nullableString(obj, 'projectId'),
      teamId: nullableString(obj, 'teamId'),
      priority: nullableString(obj, 'priority'),
    },
  };
}

export function parseResolveInput(
  obj: Record<string, unknown>
): { ok: true; value: ResolveInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'note']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'note', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      note: nullableString(obj, 'note'),
    },
  };
}
