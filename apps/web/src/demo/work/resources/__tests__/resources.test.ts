import { describe, expect, test } from 'bun:test';
import { DemoStore, type OrgRole } from '../../../store';
import { createDemoFetchWithStore } from '../../../transport';
import type { WorkState } from '../../state';

type Person = { userId: string; orgId: string; role: OrgRole; email: string; cookie: string };
type JsonResponse = { status: number; body: unknown };

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false, capabilities: [] });
  const fixtures = store.contractFixtures();
  async function make(orgId: string, role: OrgRole): Promise<Person> {
    const user = await fixtures.createUser({ orgId, role });
    const token = `session-${user.userId}`;
    store.createSession(token, user.userId, orgId);
    return { ...user, role, cookie: `achilles_session=${token}` };
  }
  async function org() {
    const orgId = await fixtures.createOrg();
    const owner = await make(orgId, 'owner');
    const member = await make(orgId, 'member');
    const admin = await make(orgId, 'admin');
    const guest = await make(orgId, 'guest');
    return { orgId, owner, member, admin, guest };
  }
  function api(person: Person) {
    return async (method: string, path: string, body?: unknown, key?: string): Promise<JsonResponse> => {
      const headers: Record<string, string> = { cookie: person.cookie };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET' && method !== 'DELETE') {
        headers['Idempotency-Key'] = key ?? `key-${crypto.randomUUID()}`;
      }
      const response = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text === '' ? null : JSON.parse(text) };
    };
  }
  return { store, org, api };
}

function seedFeature(state: WorkState, productId: string, ownerId: string, name: string) {
  const now = new Date().toISOString();
  const feature = {
    id: crypto.randomUUID(),
    productId,
    areaId: crypto.randomUUID(),
    ownerId,
    name,
    description: '',
    stage: 'discovery',
    stageReason: '',
    migrationMessage: '',
    version: 1,
    createdAt: now,
    updatedAt: now,
    subfeatureIds: [],
    dependencyIds: [],
    usedByIds: [],
    linkedWorkItemIds: [],
    documents: [],
    decisions: [],
    parentId: null,
    effectiveOn: null,
  };
  state.features.set(feature.id, feature);
  return feature;
}

describe('work connected resources demo', () => {
  test('links attach, replay, dedupe, filter by origin, reverse lookup and unlink', async () => {
    const { store, org, api } = setup();
    const { orgId, owner, member } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);
    const asset = await ownerApi('POST', '/v1/workspace/assets', { kind: 'base', title: 'Launch brief' });
    expect(asset.status).toBe(201);
    const assetId = (asset.body as { id: string }).id;
    store.workspace.assets.get(assetId)!.kind = 'doc';
    const createdAsset = await ownerApi('POST', '/v1/workspace/assets', { kind: 'base', title: 'Restricted' });
    expect(createdAsset.status).toBe(201);
    const restrictedAssetId = (createdAsset.body as { id: string }).id;
    store.workspace.assets.get(restrictedAssetId)!.kind = 'doc';

    const item = await ownerApi('POST', '/v1/work-items', {
      title: 'Review onboarding copy',
      typeKey: 'task',
      projectId: null,
      teamId: null,
      parentId: null,
      assigneeId: owner.userId,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    });
    expect(item.status).toBe(201);
    const itemId = (item.body as { id: string }).id;
    const personal = await ownerApi('POST', '/v1/work-items', {
      title: 'Personal note',
      typeKey: 'task',
      projectId: null,
      teamId: null,
      parentId: null,
      assigneeId: owner.userId,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    });
    const personalId = (personal.body as { id: string }).id;

    const source = {
      sourceModule: 'workspace',
      resourceType: 'document',
      resourceId: assetId,
      partType: null,
      partId: null,
      revisionId: null,
    };
    const body = { expectedVersion: 1, source };
    const linked = await ownerApi('POST', `/v1/work-items/${itemId}/resource-links`, body, 'link-key');
    expect(linked.status).toBe(201);
    expect(linked.body).toMatchObject({
      itemId,
      relation: 'reference',
      restricted: false,
      hasOpenAccess: true,
      hasDetachAccess: true,
      itemVersion: 2,
      title: 'Launch brief',
    });
    const linkId = (linked.body as { id: string }).id;
    const replay = await ownerApi('POST', `/v1/work-items/${itemId}/resource-links`, body, 'link-key');
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(linked.body);
    const duplicate = await ownerApi('POST', `/v1/work-items/${itemId}/resource-links`, {
      expectedVersion: 2,
      source,
    });
    expect(duplicate.status).toBe(200);
    expect((duplicate.body as { id: string }).id).toBe(linkId);
    const stale = await ownerApi('POST', `/v1/work-items/${itemId}/resource-links`, body);
    expect(stale.status).toBe(409);
    expect((stale.body as { error: { code: string } }).error.code).toBe('conflict');

    const listed = await ownerApi('GET', `/v1/work-items/${itemId}/resource-links`);
    expect(listed.status).toBe(200);
    expect((listed.body as { data: unknown[]; nextCursor: null }).data).toHaveLength(1);
    expect((listed.body as { nextCursor: null }).nextCursor).toBeNull();

    const backlinks = await ownerApi(
      'GET',
      `/v1/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${assetId}`,
    );
    expect(backlinks.status).toBe(200);
    expect((backlinks.body as { data: Array<{ itemId: string }> }).data.map((r) => r.itemId)).toEqual([
      itemId,
    ]);

    const captured = await ownerApi(
      'POST',
      '/v1/work-captures',
      {
        captureId: crypto.randomUUID(),
        source,
        targetKind: 'work_item',
        draft: {
          title: 'Capture launch recap',
          typeKey: 'task',
          projectId: null,
          teamId: null,
          parentId: null,
          assigneeId: owner.userId,
          priority: 'high',
          startOn: null,
          dueOn: '2026-12-11',
          publishOn: null,
          description: '',
          acceptance: '',
          productIds: [],
          featureIds: [],
          labels: [],
          fieldValues: {},
        },
      },
      'capture-key',
    );
    expect(captured.status).toBe(201);
    const capturedId = (captured.body as { targetId: string }).targetId;
    expect(capturedId).not.toBe(personalId);

    const workspaceItems = await ownerApi('GET', '/v1/work-items?source=workspace');
    expect(workspaceItems.status).toBe(200);
    expect((workspaceItems.body as { data: Array<{ id: string }> }).data.map((r) => r.id)).toEqual([
      capturedId,
    ]);
    const personalItems = await ownerApi('GET', '/v1/work-items?source=personal');
    const personalIds = (personalItems.body as { data: Array<{ id: string }> }).data.map((r) => r.id);
    expect(personalIds).toContain(personalId);
    expect(personalIds).not.toContain(capturedId);

    // A revoked grant hides the asset from a member who can still read the item.
    const grant = await ownerApi('POST', `/v1/workspace/assets/${restrictedAssetId}/grants`, {
      email: member.email,
      role: 'viewer',
    });
    expect(grant.status).toBe(201);
    const grantId = (grant.body as { id: string }).id;
    const hidden = await ownerApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source: { ...source, resourceId: restrictedAssetId },
      targetKind: 'work_item',
      draft: {
        title: 'Capture restricted',
        typeKey: 'task',
        projectId: null,
        teamId: null,
        parentId: null,
        assigneeId: member.userId,
        priority: 'medium',
        startOn: null,
        dueOn: null,
        publishOn: null,
        description: '',
        acceptance: '',
        productIds: [],
        featureIds: [],
        labels: [],
        fieldValues: {},
      },
    });
    expect(hidden.status).toBe(201);
    const hiddenItemId = (hidden.body as { targetId: string }).targetId;
    const beforeRevoke = await memberApi('GET', `/v1/work-items/${hiddenItemId}/resource-links`);
    expect(beforeRevoke.status).toBe(200);
    expect((beforeRevoke.body as { data: Array<{ title: string }> }).data[0]!.title).toBe('Restricted');
    const revoked = await ownerApi(
      'DELETE',
      `/v1/workspace/assets/${restrictedAssetId}/grants/${grantId}`,
    );
    expect(revoked.status).toBe(204);
    const afterRevoke = await memberApi('GET', `/v1/work-items/${hiddenItemId}/resource-links`);
    expect(afterRevoke.status).toBe(200);
    const marker = (afterRevoke.body as { data: Array<Record<string, unknown>> }).data[0]!;
    expect(marker).toMatchObject({
      relation: 'origin',
      restricted: true,
      source: null,
      title: null,
      id: null,
      linkId: null,
      hasOpenAccess: false,
      hasDetachAccess: false,
    });
    expect(JSON.stringify(afterRevoke.body)).not.toContain(restrictedAssetId);
    const memberBacklinks = await memberApi(
      'GET',
      `/v1/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${restrictedAssetId}`,
    );
    expect(memberBacklinks.status).toBe(200);
    expect((memberBacklinks.body as { data: unknown[] }).data).toEqual([]);

    const unlinked = await ownerApi(
      'DELETE',
      `/v1/work-items/${itemId}/resource-links/${linkId}?expectedVersion=2`,
    );
    expect(unlinked.status).toBe(204);
    const afterUnlink = await ownerApi('GET', `/v1/work-items/${itemId}/resource-links`);
    expect((afterUnlink.body as { data: unknown[] }).data).toEqual([]);
    expect(store.work.get(orgId)).toBeDefined();
  });

  test('context Docs link, replay, pin, viaFeature and unlink keep the original asset', async () => {
    const { store, org, api } = setup();
    const { orgId, owner } = await org();
    const ownerApi = api(owner);
    const assetRes = await ownerApi('POST', '/v1/workspace/assets', { kind: 'base', title: 'Pricing spec' });
    const assetId = (assetRes.body as { id: string }).id;
    store.workspace.assets.get(assetId)!.kind = 'doc';
    const productRes = await ownerApi('POST', '/v1/products', {
      name: 'Achilles',
      visibility: 'company',
      ownerId: owner.userId,
      memberIds: [],
      vision: '',
      audience: '',
    });
    expect(productRes.status).toBe(201);
    const productId = (productRes.body as { id: string }).id;
    const state = store.work.get(orgId)!;
    const feature = seedFeature(state, productId, owner.userId, 'Billing');

    const linked = await ownerApi(
      'POST',
      `/v1/work-contexts/product/${productId}/documents`,
      { assetId, expectedVersion: 1 },
      'doc-link',
    );
    expect(linked.status).toBe(201);
    const linkedId = (linked.body as { id: string }).id;
    expect(linked.body).toMatchObject({
      contextKind: 'product',
      contextId: productId,
      assetId,
      pinned: false,
      source: 'direct',
      viaFeature: false,
      isDirect: true,
      title: 'Pricing spec',
      contextVersion: 2,
    });
    const replay = await ownerApi(
      'POST',
      `/v1/work-contexts/product/${productId}/documents`,
      { assetId, expectedVersion: 1 },
      'doc-link',
    );
    expect(replay.status).toBe(201);
    expect((replay.body as { id: string }).id).toBe(linkedId);
    const duplicate = await ownerApi(
      'POST',
      `/v1/work-contexts/product/${productId}/documents`,
      { assetId, expectedVersion: 2 },
    );
    expect(duplicate.status).toBe(200);
    expect((duplicate.body as { id: string }).id).toBe(linkedId);
    const stale = await ownerApi(
      'POST',
      `/v1/work-contexts/product/${productId}/documents`,
      { assetId, expectedVersion: 1 },
    );
    expect(stale.status).toBe(409);

    const pinned = await ownerApi(
      'PATCH',
      `/v1/work-contexts/product/${productId}/documents/${linkedId}`,
      { pinned: true },
    );
    expect(pinned.status).toBe(200);
    expect((pinned.body as { pinned: boolean }).pinned).toBe(true);

    const featureLink = await ownerApi(
      'POST',
      `/v1/work-contexts/feature/${feature.id}/documents`,
      { assetId, expectedVersion: feature.version },
    );
    expect(featureLink.status).toBe(201);
    expect((featureLink.body as { contextKind: string }).contextKind).toBe('feature');

    const all = await ownerApi('GET', `/v1/work-contexts/product/${productId}/documents`);
    expect(all.status).toBe(200);
    const rows = (all.body as { data: Array<{ source: string; viaFeature: boolean; featureId: string | null }> }).data;
    expect(rows.map((row) => row.source)).toEqual(expect.arrayContaining(['direct', 'via_feature']));
    expect(rows.find((row) => row.viaFeature)?.featureId).toBe(feature.id);

    const removed = await ownerApi('DELETE', `/v1/work-contexts/product/${productId}/documents/${linkedId}`);
    expect(removed.status).toBe(204);
    const after = await ownerApi('GET', `/v1/work-contexts/product/${productId}/documents`);
    const afterRows = (after.body as { data: Array<{ isDirect: boolean; viaFeature: boolean }> }).data;
    expect(afterRows.some((row) => row.isDirect)).toBe(false);
    expect(afterRows.some((row) => row.viaFeature)).toBe(true);
  });

  test('meeting action captures dedupe across actors and hidden sources or destinations fail cleanly', async () => {
    const { org, api } = setup();
    const { owner, member, admin } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);
    const adminApi = api(admin);
    const meetingRes = await ownerApi('POST', '/v1/meetings', {
      kind: 'instant',
      title: 'Launch sync',
      participantIds: [member.userId],
    });
    expect(meetingRes.status).toBe(201);
    const meetingId = (meetingRes.body as { id: string }).id;
    const actionPart = crypto.randomUUID();
    const source = {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: meetingId,
      partType: 'action_item',
      partId: actionPart,
      revisionId: null,
    };
    const draft = {
      title: 'Capture launch recap',
      typeKey: 'task',
      projectId: null,
      teamId: null,
      parentId: null,
      assigneeId: member.userId,
      priority: 'high',
      startOn: null,
      dueOn: '2026-12-11',
      publishOn: null,
      description: '',
      acceptance: '',
      productIds: [],
      featureIds: [],
      labels: [],
      fieldValues: {},
    };
    const created = await ownerApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source,
      targetKind: 'work_item',
      draft,
    });
    expect(created.status).toBe(201);
    const targetId = (created.body as { targetId: string }).targetId;
    const sameAction = await memberApi('POST', '/v1/work-captures', {
      captureId: crypto.randomUUID(),
      source,
      targetKind: 'work_item',
      draft: { ...draft, assigneeId: member.userId },
    });
    expect(sameAction.status).toBe(200);
    expect((sameAction.body as { targetId: string }).targetId).toBe(targetId);
    const hiddenAdmin = await adminApi(
      'POST',
      '/v1/work-captures',
      { captureId: crypto.randomUUID(), source, targetKind: 'work_item', draft },
    );
    expect(hiddenAdmin.status).toBe(404);
    const privateProject = await ownerApi('POST', '/v1/projects', {
      name: 'Secret',
      key: 'SEC',
      description: '',
      color: '#000000',
      visibility: 'private',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    });
    expect(privateProject.status).toBe(201);
    const privateProjectId = (privateProject.body as { id: string }).id;
    const denied = await memberApi(
      'POST',
      '/v1/work-captures',
      {
        captureId: crypto.randomUUID(),
        source: { ...source, partId: crypto.randomUUID() },
        targetKind: 'work_item',
        draft: { ...draft, projectId: privateProjectId },
      },
    );
    expect(denied.status).toBe(404);
    expect((denied.body as { error: { code: string } }).error.code).toBe('not_found');
    const links = await ownerApi('GET', `/v1/work-items/${targetId}/resource-links`);
    const origins = (links.body as { data: Array<{ relation: string; source: { partId: string } }> }).data;
    expect(origins.filter((row) => row.relation === 'origin')).toHaveLength(1);
    expect(origins[0]!.source.partId).toBe(actionPart);
  });

  test('Base and Calendar projections filter ACL before grouping and reject writes', async () => {
    const { store, org, api } = setup();
    const { orgId, owner, member } = await org();
    const ownerApi = api(owner);
    const memberApi = api(member);
    const teamRes = await ownerApi('POST', '/v1/teams', {
      name: 'Marketing',
      handle: 'marketing',
      leadId: owner.userId,
      memberIds: [owner.userId],
    });
    expect(teamRes.status).toBe(201);
    const teamId = (teamRes.body as { id: string }).id;
    const project = await ownerApi('POST', '/v1/projects', {
      name: 'Q4 Launch',
      key: 'Q4L',
      description: '',
      color: '#2563eb',
      visibility: 'company',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    });
    expect(project.status).toBe(201);
    const projectId = (project.body as { id: string }).id;
    const itemRes = await ownerApi('POST', '/v1/work-items', {
      title: 'Review onboarding copy',
      typeKey: 'task',
      projectId,
      teamId,
      parentId: null,
      assigneeId: owner.userId,
      priority: 'medium',
      startOn: null,
      dueOn: '2026-12-11',
      publishOn: '2026-12-15',
      productIds: [],
      featureIds: [],
      fieldValues: {},
    });
    expect(itemRes.status).toBe(201);
    const itemId = (itemRes.body as { id: string }).id;
    const privateProject = await ownerApi('POST', '/v1/projects', {
      name: 'Private',
      key: 'PRIV',
      description: '',
      color: '#000000',
      visibility: 'private',
      leadId: owner.userId,
      ownerTeamId: null,
      memberIds: [],
      targetOn: null,
    });
    const privateProjectId = (privateProject.body as { id: string }).id;
    const hiddenItem = await ownerApi('POST', '/v1/work-items', {
      title: 'Secret launch',
      typeKey: 'task',
      projectId: privateProjectId,
      teamId: null,
      parentId: null,
      assigneeId: owner.userId,
      priority: 'medium',
      startOn: null,
      dueOn: '2026-12-11',
      publishOn: null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    });
    const hiddenItemId = (hiddenItem.body as { id: string }).id;

    const grouped = await memberApi(
      'GET',
      `/v1/base/sources/work/items?focusKind=project&focusId=${projectId}&groupBy=team`,
    );
    expect(grouped.status).toBe(200);
    expect(grouped.body).toEqual({ data: [{ team: 'Marketing', count: 1 }], nextCursor: null });
    const unfiltered = await memberApi('GET', '/v1/base/sources/work/items?fields=id');
    expect(unfiltered.status).toBe(200);
    const ids = (unfiltered.body as { data: Array<{ id: string }> }).data.map((row) => row.id);
    expect(ids).toContain(itemId);
    expect(ids).not.toContain(hiddenItemId);
    const hiddenFocus = await memberApi(
      'GET',
      `/v1/base/sources/work/items?focusKind=project&focusId=${privateProjectId}`,
    );
    expect(hiddenFocus.status).toBe(404);
    const writePost = await ownerApi('POST', '/v1/base/sources/work/items', { id: itemId, title: 'Changed' });
    expect(writePost.status).toBe(403);
    const writePatch = await ownerApi('PATCH', `/v1/base/sources/work/items/${itemId}`, {
      title: 'Changed',
    });
    expect(writePatch.status).toBe(403);
    const unchanged = await ownerApi('GET', `/v1/work-items/${itemId}`);
    expect((unchanged.body as { title: string; version: number }).title).toBe('Review onboarding copy');
    expect((unchanged.body as { version: number }).version).toBe(1);

    const markers = await memberApi(
      'GET',
      '/v1/work-calendar-markers?fromOn=2026-12-11&toOn=2026-12-15',
    );
    expect(markers.status).toBe(200);
    const markerRows = (markers.body as { data: Array<{ itemId: string; markerKind: string; dateOn: string }> }).data;
    expect(markerRows.map((row) => `${row.itemId}:${row.markerKind}:${row.dateOn}`).sort()).toEqual(
      [`${itemId}:deadline:2026-12-11`, `${itemId}:publication:2026-12-15`].sort(),
    );
    expect(markerRows.some((row) => row.itemId === hiddenItemId)).toBe(false);
    const badRange = await memberApi(
      'GET',
      '/v1/work-calendar-markers?fromOn=2026-12-15&toOn=2026-12-11',
    );
    expect(badRange.status).toBe(400);
    expect((badRange.body as { error: { code: string } }).error.code).toBe('invalid_request');
    expect(store.work.get(orgId)).toBeDefined();
  });
});
