import type { FieldError } from '../../http';
import { fieldError } from '../../http';
import { type Res, invalid, invalidField, ok, unknownFields } from './common';
import { isObj, readInteger } from './validate';

type Obj = Record<string, unknown>;

/** Raw PATCH shape: `null` is preserved so the handler can reject or clear it after version checks. */
export interface ProductChangesRaw {
  name?: string | null;
  vision?: string | null;
  audience?: string | null;
  visibility?: string | null;
  ownerId?: string | null;
  memberIds?: string[] | null;
  isArchived?: boolean | null;
}

export interface PatchProductInput {
  expectedVersion: number;
  changes: ProductChangesRaw;
}

export interface ProjectChangesRaw {
  name?: string | null;
  description?: string | null;
  color?: string | null;
  visibility?: string | null;
  leadId?: string | null;
  ownerTeamId?: string | null;
  memberIds?: string[] | null;
}

export interface PatchProjectInput {
  expectedVersion: number;
  changes: ProjectChangesRaw;
}

function shapeString(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): string | null | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (value === null) return null;
  if (typeof value !== 'string') {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a string.'));
    return undefined;
  }
  return value;
}

function shapeBool(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): boolean | null | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (value === null) return null;
  if (typeof value !== 'boolean') {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a boolean.'));
    return undefined;
  }
  return value;
}

function shapeStringArray(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): string[] | null | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (value === null) return null;
  if (!Array.isArray(value)) {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be an array of strings.'));
    return undefined;
  }
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry !== 'string') {
      errors.push(
        fieldError(`${pointer}/${index}`, 'invalid_type', 'Must be a string.')
      );
      return undefined;
    }
    out.push(entry);
  }
  return out;
}

export function validatePatchProductShape(obj: Obj): Res<PatchProductInput> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['expectedVersion', 'changes']), errors);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  let changesOut: ProductChangesRaw | undefined;

  if (!('changes' in obj)) {
    errors.push(fieldError('/changes', 'required', 'This field is required.'));
  } else if (!isObj(obj.changes)) {
    errors.push(fieldError('/changes', 'invalid_type', 'Must be an object.'));
  } else {
    const raw = obj.changes;
    unknownFields(
      raw,
      new Set([
        'name',
        'vision',
        'audience',
        'visibility',
        'ownerId',
        'memberIds',
        'isArchived',
      ]),
      errors,
      '/changes'
    );
    const out: ProductChangesRaw = {};
    const name = shapeString(raw, 'name', '/changes/name', errors);
    if (name !== undefined) out.name = name;
    const vision = shapeString(raw, 'vision', '/changes/vision', errors);
    if (vision !== undefined) out.vision = vision;
    const audience = shapeString(raw, 'audience', '/changes/audience', errors);
    if (audience !== undefined) out.audience = audience;
    const visibility = shapeString(raw, 'visibility', '/changes/visibility', errors);
    if (visibility !== undefined) out.visibility = visibility;
    const ownerId = shapeString(raw, 'ownerId', '/changes/ownerId', errors);
    if (ownerId !== undefined) out.ownerId = ownerId;
    const memberIds = shapeStringArray(raw, 'memberIds', '/changes/memberIds', errors);
    if (memberIds !== undefined) out.memberIds = memberIds;
    const isArchived = shapeBool(raw, 'isArchived', '/changes/isArchived', errors);
    if (isArchived !== undefined) out.isArchived = isArchived;
    changesOut = out;
  }

  if (errors.length > 0) return invalid(errors);
  if (expectedVersion === undefined || changesOut === undefined) {
    return invalidField('/changes');
  }
  return ok({ expectedVersion, changes: changesOut });
}

export function validatePatchProjectShape(obj: Obj): Res<PatchProjectInput> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['expectedVersion', 'changes']), errors);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  let changesOut: ProjectChangesRaw | undefined;

  if (!('changes' in obj)) {
    errors.push(fieldError('/changes', 'required', 'This field is required.'));
  } else if (!isObj(obj.changes)) {
    errors.push(fieldError('/changes', 'invalid_type', 'Must be an object.'));
  } else {
    const raw = obj.changes;
    unknownFields(
      raw,
      new Set([
        'name',
        'description',
        'color',
        'visibility',
        'leadId',
        'ownerTeamId',
        'memberIds',
      ]),
      errors,
      '/changes'
    );
    const out: ProjectChangesRaw = {};
    const name = shapeString(raw, 'name', '/changes/name', errors);
    if (name !== undefined) out.name = name;
    const description = shapeString(raw, 'description', '/changes/description', errors);
    if (description !== undefined) out.description = description;
    const color = shapeString(raw, 'color', '/changes/color', errors);
    if (color !== undefined) out.color = color;
    const visibility = shapeString(raw, 'visibility', '/changes/visibility', errors);
    if (visibility !== undefined) out.visibility = visibility;
    const leadId = shapeString(raw, 'leadId', '/changes/leadId', errors);
    if (leadId !== undefined) out.leadId = leadId;
    const ownerTeamId = shapeString(raw, 'ownerTeamId', '/changes/ownerTeamId', errors);
    if (ownerTeamId !== undefined) out.ownerTeamId = ownerTeamId;
    const memberIds = shapeStringArray(raw, 'memberIds', '/changes/memberIds', errors);
    if (memberIds !== undefined) out.memberIds = memberIds;
    changesOut = out;
  }

  if (errors.length > 0) return invalid(errors);
  if (expectedVersion === undefined || changesOut === undefined) {
    return invalidField('/changes');
  }
  return ok({ expectedVersion, changes: changesOut });
}
