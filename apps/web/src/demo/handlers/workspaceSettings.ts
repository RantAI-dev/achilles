import type { components } from '../../api/schema.gen';
import { collectUnknownFields, errorResponse, fieldError, jsonResponse } from '../http';
import { canCreateSpaceUnderPolicy, isOrgAdmin, policyOf } from '../workspaceAccess';
import type { SpaceCreationPolicy } from '../workspaceStore';
import { readWorkspaceBody } from '../workspaceBody';
import { type RequestContext, resolveCaller } from './auth';

type WorkspaceSettingsResponse = components['schemas']['WorkspaceSettingsResponse'];

const POLICIES: readonly string[] = ['admins_only', 'admins_and_leads', 'all_members'];
const PATCH_KEYS = new Set(['spaceCreationPolicy']);

export function handleGetWorkspaceSettings(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  if (auth.caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  const body: WorkspaceSettingsResponse = {
    spaceCreationPolicy: policyOf(ctx.store, auth.caller.orgId),
    canCreateSpace: canCreateSpaceUnderPolicy(ctx.store, auth.caller),
  };
  return jsonResponse(body, 200, ctx.requestId);
}

export async function handlePatchWorkspaceSettings(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readWorkspaceBody(ctx);
  if (!read.ok) return read.response;
  const { obj } = read;
  const errors = collectUnknownFields(obj, PATCH_KEYS);
  // The policy is required: a body without a valid one is a 400 on the field, whatever the caller's role.
  const value = obj.spaceCreationPolicy;
  if (typeof value !== 'string' || !POLICIES.includes(value)) {
    errors.push(fieldError('/spaceCreationPolicy', 'invalid', 'Use admins_only, admins_and_leads or all_members.'));
  }
  // Like the server, a body that does not parse is answered before the caller's role is looked at.
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });

  const caller = auth.caller;
  if (!isOrgAdmin(caller.role)) return errorResponse('permission_denied', ctx.requestId);
  ctx.store.workspace.policies.set(caller.orgId, value as SpaceCreationPolicy);
  ctx.store.audit(caller.orgId, 'workspace.settings_updated', 'workspace_settings', caller.orgId);
  const body: WorkspaceSettingsResponse = {
    spaceCreationPolicy: policyOf(ctx.store, caller.orgId),
    canCreateSpace: canCreateSpaceUnderPolicy(ctx.store, caller),
  };
  return jsonResponse(body, 200, ctx.requestId);
}
