import type { components } from '../../api/schema.gen';
import { collectUnknownFields, errorResponse, fieldError, jsonResponse, readJsonObject } from '../http';
import { canCreateSpaceUnderPolicy, isOrgAdmin, policyOf } from '../workspaceAccess';
import type { SpaceCreationPolicy } from '../workspaceStore';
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
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) return errorResponse('invalid_request', ctx.requestId);
  const errors = collectUnknownFields(obj, PATCH_KEYS);
  if ('spaceCreationPolicy' in obj) {
    const value = obj.spaceCreationPolicy;
    if (typeof value !== 'string' || !POLICIES.includes(value)) {
      errors.push(fieldError('/spaceCreationPolicy', 'invalid', 'Use admins_only, admins_and_leads or all_members.'));
    }
  }
  // Like the server, a body that does not parse is answered before the caller's role is looked at.
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });

  const caller = auth.caller;
  if (!isOrgAdmin(caller.role)) return errorResponse('permission_denied', ctx.requestId);
  if (typeof obj.spaceCreationPolicy === 'string') {
    ctx.store.workspace.policies.set(caller.orgId, obj.spaceCreationPolicy as SpaceCreationPolicy);
    ctx.store.audit(caller.orgId, 'workspace.settings_updated', 'workspace_settings', caller.orgId);
  }
  const body: WorkspaceSettingsResponse = {
    spaceCreationPolicy: policyOf(ctx.store, caller.orgId),
    canCreateSpace: canCreateSpaceUnderPolicy(ctx.store, caller),
  };
  return jsonResponse(body, 200, ctx.requestId);
}
