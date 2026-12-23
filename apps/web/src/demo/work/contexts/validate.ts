import type { FieldError } from '../../http';
import { escapeJsonPointer, fieldError } from '../../http';
import {
  type Res,
  type SchemaOf,
  invalid,
  ok,
  unknownFields,
} from './common';

type Obj = Record<string, unknown>;

export function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[],
  opts: { optional?: boolean; nullable?: boolean } = {}
): string | null | undefined {
  const optional = opts.optional ?? false;
  const nullable = opts.nullable ?? false;
  if (!(key in obj)) {
    if (!optional) errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return undefined;
  }
  const value = obj[key];
  if (value === null) {
    if (optional || nullable) return null;
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a string.'));
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a string.'));
    return undefined;
  }
  return value;
}

function readBoolean(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): boolean | undefined {
  if (!(key in obj)) {
    errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return undefined;
  }
  const value = obj[key];
  if (typeof value !== 'boolean') {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a boolean.'));
    return undefined;
  }
  return value;
}

export function readInteger(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): number | undefined {
  if (!(key in obj)) {
    errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return undefined;
  }
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be a whole number.'));
    return undefined;
  }
  return value;
}

function readStringArray(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
): string[] | undefined {
  if (!(key in obj)) {
    errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return undefined;
  }
  const value = obj[key];
  if (!Array.isArray(value)) {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be an array of strings.'));
    return undefined;
  }
  let valid = true;
  const out: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'string') {
      valid = false;
      errors.push(
        fieldError(`${pointer}/${index}`, 'invalid_type', 'Must be a string.')
      );
    } else {
      out.push(entry);
    }
  });
  return valid ? out : undefined;
}

function readParticipants(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[]
):
  | { userId: string; roleLabel: string }[]
  | undefined {
  if (!(key in obj)) {
    errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return undefined;
  }
  const value = obj[key];
  if (!Array.isArray(value)) {
    errors.push(
      fieldError(pointer, 'invalid_type', 'Must be an array of participants.')
    );
    return undefined;
  }
  let valid = true;
  const out: { userId: string; roleLabel: string }[] = [];
  const keys = new Set(['userId', 'roleLabel']);
  value.forEach((entry, index) => {
    const base = `${pointer}/${index}`;
    if (!isObj(entry)) {
      valid = false;
      errors.push(fieldError(base, 'invalid_type', 'Must be an object.'));
      return;
    }
    unknownFields(entry, keys, errors, base);
    const userId = readString(entry, 'userId', `${base}/userId`, errors);
    const roleLabel = readString(entry, 'roleLabel', `${base}/roleLabel`, errors);
    if (typeof userId !== 'string' || typeof roleLabel !== 'string') {
      valid = false;
    } else {
      out.push({ userId, roleLabel });
    }
  });
  return valid ? out : undefined;
}

function writeNested(
  obj: Obj,
  key: string,
  prefix: string,
  errors: FieldError[],
  allowed: ReadonlySet<string>
): Obj | null {
  const pointer = `${prefix}/${escapeJsonPointer(key)}`;
  if (!(key in obj)) {
    errors.push(fieldError(pointer, 'required', 'This field is required.'));
    return null;
  }
  const value = obj[key];
  if (!isObj(value)) {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be an object.'));
    return null;
  }
  unknownFields(value, allowed, errors, pointer);
  return value;
}

const STAGE_KEYS = new Set(['todo', 'inProgress', 'inReview', 'done']);

function readStagesShape(
  obj: Obj,
  key: string,
  pointer: string,
  errors: FieldError[],
  optional: boolean
): SchemaOf<'TeamStageLabels'> | null | undefined {
  if (!(key in obj) || obj[key] === null) {
    if (!optional && !(key in obj)) {
      errors.push(fieldError(pointer, 'required', 'This field is required.'));
    }
    return obj[key] === null || optional ? null : undefined;
  }
  const value = obj[key];
  if (!isObj(value)) {
    errors.push(fieldError(pointer, 'invalid_type', 'Must be an object.'));
    return undefined;
  }
  unknownFields(value, STAGE_KEYS, errors, pointer);
  const out = { todo: '', inProgress: '', inReview: '', done: '' };
  let valid = true;
  for (const keyName of ['todo', 'inProgress', 'inReview', 'done'] as const) {
    const raw = readString(value, keyName, `${pointer}/${keyName}`, errors);
    if (typeof raw !== 'string') valid = false;
    else out[keyName] = raw;
  }
  return valid ? out : undefined;
}

function readSettingsShape(
  obj: Obj,
  prefix: string,
  errors: FieldError[],
  includeExpectedVersion: boolean
): SchemaOf<'WorkTeamSettingsInput'> | null {
  const base = prefix;
  const allowed = new Set(['template', 'defaultView', 'defaultTypeId', 'stages']);
  if (includeExpectedVersion) allowed.add('expectedVersion');
  unknownFields(obj, allowed, errors, base);
  const template = readString(obj, 'template', `${base}/template`, errors);
  const defaultView = readString(obj, 'defaultView', `${base}/defaultView`, errors);
  const defaultTypeId = readString(obj, 'defaultTypeId', `${base}/defaultTypeId`, errors, {
    optional: true,
    nullable: true,
  });
  const stages = readStagesShape(obj, 'stages', `${base}/stages`, errors, true);
  if (typeof template !== 'string' || typeof defaultView !== 'string') return null;
  return {
    template,
    defaultView,
    defaultTypeId: typeof defaultTypeId === 'string' ? defaultTypeId : null,
    stages: stages ?? null,
  };
}

export function validateNewProject(obj: Obj): Res<SchemaOf<'NewProject'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['key', 'name', 'description', 'color', 'visibility', 'leadId', 'ownerTeamId', 'memberIds', 'targetOn']), errors);
  const key = readString(obj, 'key', '/key', errors);
  const name = readString(obj, 'name', '/name', errors);
  const description = readString(obj, 'description', '/description', errors);
  const color = readString(obj, 'color', '/color', errors);
  const visibility = readString(obj, 'visibility', '/visibility', errors);
  const leadId = readString(obj, 'leadId', '/leadId', errors);
  const ownerTeamId = readString(obj, 'ownerTeamId', '/ownerTeamId', errors, { optional: true, nullable: true });
  const memberIds = readStringArray(obj, 'memberIds', '/memberIds', errors);
  const targetOn = readString(obj, 'targetOn', '/targetOn', errors, { optional: true, nullable: true });
  if (errors.length > 0) return invalid(errors);
  return ok({
    key: key as string,
    name: name as string,
    description: description as string,
    color: color as string,
    visibility: visibility as string,
    leadId: leadId as string,
    ownerTeamId: typeof ownerTeamId === 'string' ? ownerTeamId : null,
    memberIds: memberIds as string[],
    targetOn: typeof targetOn === 'string' ? targetOn : null,
  });
}

export function validateNewProduct(obj: Obj): Res<SchemaOf<'NewProduct'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['name', 'vision', 'audience', 'visibility', 'ownerId', 'memberIds']), errors);
  const name = readString(obj, 'name', '/name', errors);
  const vision = readString(obj, 'vision', '/vision', errors);
  const audience = readString(obj, 'audience', '/audience', errors);
  const visibility = readString(obj, 'visibility', '/visibility', errors);
  const ownerId = readString(obj, 'ownerId', '/ownerId', errors);
  const memberIds = readStringArray(obj, 'memberIds', '/memberIds', errors);
  if (errors.length > 0) return invalid(errors);
  return ok({
    name: name as string,
    vision: vision as string,
    audience: audience as string,
    visibility: visibility as string,
    ownerId: ownerId as string,
    memberIds: memberIds as string[],
  });
}

export function validateReplaceProjectLinks(
  obj: Obj
): Res<SchemaOf<'ReplaceProjectLinks'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['expectedVersion', 'links']), errors);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  const links: SchemaOf<'ProjectProductLink'>[] = [];
  if (!('links' in obj)) {
    errors.push(fieldError('/links', 'required', 'This field is required.'));
  } else if (!Array.isArray(obj.links)) {
    errors.push(fieldError('/links', 'invalid_type', 'Must be an array.'));
  } else {
    obj.links.forEach((entry, index) => {
      const base = `/links/${index}`;
      if (!isObj(entry)) {
        errors.push(fieldError(base, 'invalid_type', 'Must be an object.'));
        return;
      }
      unknownFields(entry, new Set(['productId', 'mode', 'itemIds']), errors, base);
      const productId = readString(entry, 'productId', `${base}/productId`, errors);
      const mode = readString(entry, 'mode', `${base}/mode`, errors);
      const itemIds = readStringArray(entry, 'itemIds', `${base}/itemIds`, errors);
      if (typeof productId === 'string' && typeof mode === 'string' && itemIds) {
        links.push({ productId, mode, itemIds });
      }
    });
  }
  if (errors.length > 0) return invalid(errors);
  return ok({ expectedVersion: expectedVersion as number, links });
}

export function validateCreateTeamLink(
  obj: Obj
): Res<SchemaOf<'CreateTeamLink'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['teamId', 'responsibility', 'contactId', 'participants']), errors);
  const teamId = readString(obj, 'teamId', '/teamId', errors);
  const responsibility = readString(obj, 'responsibility', '/responsibility', errors);
  const contactId = readString(obj, 'contactId', '/contactId', errors);
  const participants = readParticipants(obj, 'participants', '/participants', errors);
  if (errors.length > 0) return invalid(errors);
  return ok({
    teamId: teamId as string,
    responsibility: responsibility as string,
    contactId: contactId as string,
    participants: participants ?? [],
  });
}

export function validateUpdateTeamLink(
  obj: Obj
): Res<SchemaOf<'UpdateTeamLink'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['teamId', 'responsibility', 'contactId', 'participants', 'expectedVersion']), errors);
  const teamId = readString(obj, 'teamId', '/teamId', errors, { optional: true, nullable: true });
  const responsibility = readString(obj, 'responsibility', '/responsibility', errors);
  const contactId = readString(obj, 'contactId', '/contactId', errors);
  const participants = readParticipants(obj, 'participants', '/participants', errors);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  if (errors.length > 0) return invalid(errors);
  return ok({
    teamId: typeof teamId === 'string' ? teamId : null,
    responsibility: responsibility as string,
    contactId: contactId as string,
    participants: participants ?? [],
    expectedVersion: expectedVersion as number,
  });
}

export function validateCreateContributor(
  obj: Obj
): Res<SchemaOf<'CreateContributor'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['userId', 'roleLabel']), errors);
  const userId = readString(obj, 'userId', '/userId', errors);
  const roleLabel = readString(obj, 'roleLabel', '/roleLabel', errors);
  if (errors.length > 0) return invalid(errors);
  return ok({ userId: userId as string, roleLabel: roleLabel as string });
}

export function validateUpdateContributor(
  obj: Obj
): Res<SchemaOf<'UpdateContributor'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['roleLabel', 'expectedVersion']), errors);
  const roleLabel = readString(obj, 'roleLabel', '/roleLabel', errors);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  if (errors.length > 0) return invalid(errors);
  return ok({
    roleLabel: roleLabel as string,
    expectedVersion: expectedVersion as number,
  });
}

export function validateUpdateTeamSettings(
  obj: Obj
): Res<SchemaOf<'UpdateTeamSettings'>> {
  const errors: FieldError[] = [];
  const baseSettings = readSettingsShape(obj, '', errors, true);
  const expectedVersion = readInteger(obj, 'expectedVersion', '/expectedVersion', errors);
  if (errors.length > 0 || !baseSettings) return invalid(errors);
  return ok({
    template: baseSettings.template,
    defaultView: baseSettings.defaultView,
    defaultTypeId: baseSettings.defaultTypeId ?? null,
    stages: baseSettings.stages ?? null,
    expectedVersion: expectedVersion as number,
  });
}

export function validateCreateWorkTeamRequest(
  obj: Obj
): Res<SchemaOf<'CreateWorkTeamRequest'>> {
  const errors: FieldError[] = [];
  unknownFields(obj, new Set(['team', 'settings', 'context', 'assignment']), errors);
  const team = writeNested(obj, 'team', '', errors, new Set(['name', 'handle', 'description', 'leadId', 'memberIds', 'autoSpace', 'icon', 'color']));
  let teamOut: SchemaOf<'WorkTeamSpec'> | null = null;
  if (team) {
    const name = readString(team, 'name', '/team/name', errors);
    const handle = readString(team, 'handle', '/team/handle', errors);
    const description = readString(team, 'description', '/team/description', errors, { optional: true, nullable: true });
    const leadId = readString(team, 'leadId', '/team/leadId', errors);
    const memberIds = readStringArray(team, 'memberIds', '/team/memberIds', errors);
    const autoSpace = readBoolean(team, 'autoSpace', '/team/autoSpace', errors);
    const icon = readString(team, 'icon', '/team/icon', errors, { optional: true, nullable: true });
    const color = readString(team, 'color', '/team/color', errors, { optional: true, nullable: true });
    if (
      typeof name === 'string' &&
      typeof handle === 'string' &&
      typeof leadId === 'string' &&
      memberIds &&
      typeof autoSpace === 'boolean'
    ) {
      teamOut = {
        name,
        handle,
        description: typeof description === 'string' ? description : null,
        leadId,
        memberIds,
        autoSpace,
        icon,
        color,
      };
    }
  }

  let settingsOut: SchemaOf<'WorkTeamSettingsInput'> | null = null;
  if (!('settings' in obj)) {
    errors.push(fieldError('/settings', 'required', 'This field is required.'));
  } else if (!isObj(obj.settings)) {
    errors.push(fieldError('/settings', 'invalid_type', 'Must be an object.'));
  } else {
    settingsOut = readSettingsShape(obj.settings, '/settings', errors, false);
  }

  let contextOut: SchemaOf<'WorkTeamInitialContext'> | null = null;
  if ('context' in obj && obj.context !== null) {
    if (!isObj(obj.context)) {
      errors.push(fieldError('/context', 'invalid_type', 'Must be an object.'));
    } else {
      const ctx = obj.context;
      unknownFields(ctx, new Set(['kind', 'id', 'responsibility', 'leadRoleLabel']), errors, '/context');
      const kind = readString(ctx, 'kind', '/context/kind', errors);
      const id = readString(ctx, 'id', '/context/id', errors);
      const responsibility = readString(ctx, 'responsibility', '/context/responsibility', errors, { optional: true, nullable: true });
      const leadRoleLabel = readString(ctx, 'leadRoleLabel', '/context/leadRoleLabel', errors, { optional: true, nullable: true });
      if (typeof kind === 'string' && typeof id === 'string') {
        contextOut = {
          kind,
          id,
          responsibility: typeof responsibility === 'string' ? responsibility : null,
          leadRoleLabel: typeof leadRoleLabel === 'string' ? leadRoleLabel : null,
        };
      }
    }
  }

  let assignmentOut: SchemaOf<'WorkTeamInitialAssignment'> | null = null;
  if ('assignment' in obj && obj.assignment !== null) {
    if (!isObj(obj.assignment)) {
      errors.push(fieldError('/assignment', 'invalid_type', 'Must be an object.'));
    } else {
      const assign = obj.assignment;
      unknownFields(assign, new Set(['itemId', 'expectedVersion']), errors, '/assignment');
      const itemId = readString(assign, 'itemId', '/assignment/itemId', errors);
      const expectedVersion = readInteger(assign, 'expectedVersion', '/assignment/expectedVersion', errors);
      if (typeof itemId === 'string' && expectedVersion !== undefined) {
        assignmentOut = { itemId, expectedVersion };
      }
    }
  }

  if (errors.length > 0 || !teamOut || !settingsOut) return invalid(errors);
  return ok({
    team: teamOut,
    settings: settingsOut,
    context: contextOut,
    assignment: assignmentOut,
  });
}
