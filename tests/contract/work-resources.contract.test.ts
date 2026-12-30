// Contract tests for connected Work resources: links, reverse lookup, captures, context Docs,
// and read-only Base/Calendar projections (including ACL intersection and revocation).
import { expect, setDefaultTimeout, test } from 'bun:test';

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import {
  api,
  createTeam,
  json,
  orgWithRoles,
  person,
  type Page,
  type Person,
} from './org-fixtures.ts';
import { syncOrgTuples } from './workspace-fixtures.ts';
import { newItem, newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';
import { create as createMeeting, type MeetingDetail } from './meetings-fixtures.ts';

setDefaultTimeout(30_000);

type Asset = { id: string; title: string; kind: string };
type Grant = { id: string; role: string };
type ResourceRef = {
  sourceModule: string;
  resourceType: string;
  resourceId: string;
  partType?: string | null;
  partId?: string | null;
  revisionId?: string | null;
};
type ResourceLink = {
  id: string | null;
  linkId: string | null;
  itemId: string;
  relation: string;
  source: ResourceRef | null;
  title: string | null;
  restricted: boolean;
  hasOpenAccess: boolean;
  hasDetachAccess: boolean;
  itemVersion: number;
  createdAt: string;
};
type ContextDoc = {
  id: string;
  contextKind: string;
  contextId: string;
  assetId: string;
  revisionId: string | null;
  pinned: boolean;
  source: string;
  viaFeature: boolean;
  isDirect: boolean;
  featureId: string | null;
  title: string;
  contextVersion: number | null;
  createdAt: string;
};
type CaptureResult = {
  targetKind: string;
  targetId: string;
  key: string;
  title: string;
  version: number;
};

function assetRef(id: string): ResourceRef {
  return {
    sourceModule: 'workspace',
    resourceType: 'document',
    resourceId: id,
    partType: null,
    partId: null,
    revisionId: null,
  };
}

function captureBody(
  captureId: string,
  source: ResourceRef,
  assigneeId: string,
  projectId: string | null,
) {
  return {
    captureId,
    source,
    targetKind: 'work_item',
    draft: {
      title: 'Capture launch recap',
      typeKey: 'task',
      projectId,
      teamId: null,
      parentId: null,
      assigneeId,
      priority: 'high',
      startOn: null,
      dueOn: '2026-12-11',
      productIds: [],
      featureIds: [],
      fieldValues: {},
    },
  };
}

describeContract('tasks', (target) => {
  test('project health and Base agree with work item readiness for open children', async () => {
    const actor = await person(target(), 'owner');
    const request = workApi(target(), actor);
    const project = await json<{ id: string }>(await request('POST', '/projects', newProject(actor.userId)), 201);
    const body = { ...newItem(actor.userId), projectId: project.id };
    const parent = await json<WorkRow>(await request('POST', '/work-items', body), 201);
    const child = await json<WorkRow>(await request('POST', '/work-items', { ...body, parentId: parent.id }), 201);
    const check = async (blocked: boolean) => {
      const controls = await json<{ healthReasons: string[] }>(await request('GET', `/projects/${project.id}/controls`), 200);
      expect(controls.healthReasons.includes('blocked_task')).toBe(blocked);
      const rows = await json<Page<{ id: string; isBlocked: boolean }>>(
        await request('GET', '/base/sources/work/items?fields=id,isBlocked'), 200,
      );
      expect(rows.data.find(row => row.id === parent.id)?.isBlocked).toBe(blocked);
    };
    await check(true);
    await json(await request('POST', `/work-items/${child.id}/transition`, {
      expectedVersion: child.version, category: 'done',
    }), 200);
    await check(false);
  });

  async function createAsset(caller: Person, title: string): Promise<Asset> {
    return json<Asset>(
      await api(target(), 'POST', '/v1/workspace/assets', {
        cookie: caller.cookie,
        body: { kind: 'doc', title },
      }),
      201,
    );
  }

  async function grantViewer(owner: Person, assetId: string, recipient: Person): Promise<Grant> {
    return json<Grant>(
      await api(target(), 'POST', `/v1/workspace/assets/${assetId}/grants`, {
        cookie: owner.cookie,
        body: { email: recipient.email, role: 'viewer' },
      }),
      201,
    );
  }

  async function revokeGrant(owner: Person, assetId: string, grantId: string): Promise<void> {
    const res = await api(target(), 'DELETE', `/v1/workspace/assets/${assetId}/grants/${grantId}`, {
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
  }

  test('resource links attach, replay, dedupe, reverse lookup, unlink and filter work by origin', async () => {
    const { orgId, owner, admin } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const ownerApi = workApi(target(), owner);
    const asset = await createAsset(owner, 'Launch brief');
    const item = await json<WorkRow>(
      await ownerApi('POST', '/work-items', newItem(owner.userId)),
      201,
    );
    const personal = await json<WorkRow>(
      await ownerApi('POST', '/work-items', { ...newItem(owner.userId), title: 'Personal note' }),
      201,
    );

    const key = Bun.randomUUIDv7();
    const body = { expectedVersion: 1, source: assetRef(asset.id) };
    const created = await json<ResourceLink>(
      await ownerApi('POST', `/work-items/${item.id}/resource-links`, body, key),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({
      itemId: item.id,
      relation: 'reference',
      restricted: false,
      hasOpenAccess: true,
      hasDetachAccess: true,
      itemVersion: 2,
      title: 'Launch brief',
    });
    expect(created.source?.resourceId).toBe(asset.id);
    expect(created.id).not.toBeNull();

    // Identical retry returns the same 201 response and writes nothing new.
    const replayed = await json<ResourceLink>(
      await ownerApi('POST', `/work-items/${item.id}/resource-links`, body, key),
      201,
    );
    expect(replayed.id).toBe(created.id);
    expect(replayed.itemVersion).toBe(2);

    // Same active pair with a new key is 200 with no new row and no version bump.
    const duplicate = await json<ResourceLink>(
      await ownerApi('POST', `/work-items/${item.id}/resource-links`, {
        expectedVersion: 2,
        source: assetRef(asset.id),
      }),
      200,
    );
    expect(duplicate.id).toBe(created.id);
    expect(duplicate.itemVersion).toBe(2);

    // Stale version conflicts.
    await expectErrorEnvelope(
      await ownerApi('POST', `/work-items/${item.id}/resource-links`, body),
      'conflict',
    );

    const listed = await json<Page<ResourceLink>>(
      await ownerApi('GET', `/work-items/${item.id}/resource-links`),
      200,
    );
    expect(listed.nextCursor).toBeNull();
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0].source?.resourceId).toBe(asset.id);

    const backlinks = await json<Page<{ itemId: string; relation: string; linkId: string }>>(
      await ownerApi(
        'GET',
        `/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${asset.id}`,
      ),
      200,
    );
    expect(backlinks.nextCursor).toBeNull();
    expect(backlinks.data.map((row) => row.itemId)).toEqual([item.id]);

    // Source filter reads active capture origins; personally created items have no origin.
    const capturedFromAsset = await json<CaptureResult>(
      await ownerApi(
        'POST',
        '/work-captures',
        captureBody(Bun.randomUUIDv7(), assetRef(asset.id), owner.userId, null),
        Bun.randomUUIDv7(),
      ),
      201,
    );
    const fromWorkspace = await json<Page<{ id: string }>>(
      await ownerApi('GET', '/work-items?source=workspace'),
      200,
    );
    expect(fromWorkspace.data.map((row) => row.id)).toEqual([capturedFromAsset.targetId]);
    const personalOnly = await json<Page<{ id: string }>>(
      await ownerApi('GET', '/work-items?source=personal'),
      200,
    );
    const personalIds = personalOnly.data.map((row) => row.id);
    expect(personalIds).toContain(personal.id);
    expect(personalIds).not.toContain(capturedFromAsset.targetId);

    // A caller who can read the item but not the My Drive asset gets no metadata.
    const hidden = await json<Page<ResourceLink>>(
      await workApi(target(), admin)('GET', `/work-items/${item.id}/resource-links`),
      200,
    );
    expect(hidden.data).toEqual([]);
    const hiddenBacklinks = await json<Page<{ itemId: string }>>(
      await workApi(target(), admin)(
        'GET',
        `/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${asset.id}`,
      ),
      200,
    );
    expect(hiddenBacklinks.data).toEqual([]);

    const removed = await ownerApi(
      'DELETE',
      `/work-items/${item.id}/resource-links/${created.id}?expectedVersion=2`,
    );
    expect(removed.status).toBe(204);
    expect((await api(target(), 'GET', `/v1/work-items/${item.id}`, { cookie: owner.cookie })).status).toBe(200);
    expect((await api(target(), 'GET', `/v1/workspace/assets/${asset.id}`, { cookie: owner.cookie })).status).toBe(200);
    const after = await json<Page<ResourceLink>>(
      await ownerApi('GET', `/work-items/${item.id}/resource-links`),
      200,
    );
    expect(after.data).toEqual([]);
  });

  test('revoked asset access hides backlinks and context Docs; hidden origin becomes Restricted source', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), visibility: 'company' }),
      201,
    );
    const item = await json<WorkRow>(
      await ownerApi('POST', '/work-items', {
        ...newItem(owner.userId),
        projectId: project.id,
      }),
      201,
    );
    const asset = await createAsset(owner, 'Restricted launch brief');
    const grant = await grantViewer(owner, asset.id, member);

    const link = await json<ResourceLink>(
      await ownerApi('POST', `/work-items/${item.id}/resource-links`, {
        expectedVersion: item.version,
        source: assetRef(asset.id),
      }),
      201,
    );

    const before = await json<Page<{ itemId: string }>>(
      await memberApi(
        'GET',
        `/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${asset.id}`,
      ),
      200,
    );
    expect(before.data.map((row) => row.itemId)).toEqual([item.id]);

    await revokeGrant(owner, asset.id, grant.id);

    const after = await json<Page<{ itemId: string }>>(
      await memberApi(
        'GET',
        `/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${asset.id}`,
      ),
      200,
    );
    expect(after.data).toEqual([]);
    const memberLinks = await json<Page<ResourceLink>>(
      await memberApi('GET', `/work-items/${item.id}/resource-links`),
      200,
    );
    expect(memberLinks.data).toEqual([]);

    // An origin link whose source is now hidden only exposes the restricted marker.
    const captured = await json<CaptureResult>(
      await ownerApi(
        'POST',
        '/work-captures',
        captureBody(Bun.randomUUIDv7(), assetRef(asset.id), member.userId, null),
      ),
      201,
    );
    const origin = await json<Page<ResourceLink>>(
      await memberApi('GET', `/work-items/${captured.targetId}/resource-links`),
      200,
    );
    expect(origin.data).toHaveLength(1);
    const marker = origin.data[0];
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
    const serialized = JSON.stringify(origin);
    expect(serialized).not.toContain(asset.id);
    expect(serialized).not.toContain('Restricted launch brief');

    // Context Docs also drop the hidden asset, and mutation with the hidden asset is 404.
    const product = await json<WorkRow>(
      await ownerApi('POST', '/products', newProduct(owner.userId)),
      201,
    );
    const docKey = Bun.randomUUIDv7();
    await json<ContextDoc>(
      await ownerApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 1 },
        docKey,
      ),
      201,
    );
    const hiddenDocs = await json<Page<ContextDoc>>(
      await memberApi('GET', `/work-contexts/product/${product.id}/documents`),
      200,
    );
    expect(hiddenDocs.data).toEqual([]);
    await expectErrorEnvelope(
      await memberApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 2 },
        docKey,
      ),
      'not_found',
    );
    expect(link.id).not.toBeNull();
  });

  test('context Docs link, replay, pin, viaFeature and unlink keep the original asset', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const ownerApi = workApi(target(), owner);
    const asset = await createAsset(owner, 'Pricing spec');
    const product = await json<WorkRow>(
      await ownerApi('POST', '/products', newProduct(owner.userId)),
      201,
    );

    const key = Bun.randomUUIDv7();
    const linked = await json<ContextDoc>(
      await ownerApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 1 },
        key,
      ),
      201,
    );
    expectCamelCaseKeys(linked);
    expect(linked).toMatchObject({
      contextKind: 'product',
      contextId: product.id,
      assetId: asset.id,
      pinned: false,
      source: 'direct',
      viaFeature: false,
      isDirect: true,
      title: 'Pricing spec',
      contextVersion: 2,
    });

    const replay = await json<ContextDoc>(
      await ownerApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 1 },
        key,
      ),
      201,
    );
    expect(replay.id).toBe(linked.id);

    const duplicate = await json<ContextDoc>(
      await ownerApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 2 },
        Bun.randomUUIDv7(),
      ),
      200,
    );
    expect(duplicate.id).toBe(linked.id);

    await expectErrorEnvelope(
      await ownerApi(
        'POST',
        `/work-contexts/product/${product.id}/documents`,
        { assetId: asset.id, expectedVersion: 1 },
      ),
      'conflict',
    );

    const pinned = await json<ContextDoc>(
      await ownerApi(
        'PATCH',
        `/work-contexts/product/${product.id}/documents/${linked.id}`,
        { pinned: true },
      ),
      200,
    );
    expect(pinned.pinned).toBe(true);

    // Feature documentation shows up on the product as viaFeature.
    const area = await json<{ id: string }>(
      await ownerApi('POST', `/products/${product.id}/areas`, { name: 'General', isDefault: true }),
      201,
    );
    const feature = await json<{ id: string; version: number }>(
      await ownerApi('POST', `/products/${product.id}/features`, {
        name: 'Billing',
        areaId: area.id,
      }),
      201,
    );
    const readerDoc = await createAsset(member, 'Reader proposal');
    await expectErrorEnvelope(await workApi(target(), member)(
      'POST', `/work-contexts/feature/${feature.id}/documents`,
      { assetId: readerDoc.id, expectedVersion: feature.version },
    ), 'permission_denied');
    const featureLink = await json<ContextDoc>(
      await ownerApi(
        'POST',
        `/work-contexts/feature/${feature.id}/documents`,
        { assetId: asset.id, expectedVersion: feature.version },
        Bun.randomUUIDv7(),
      ),
      201,
    );
    expect(featureLink.contextKind).toBe('feature');

    const all = await json<Page<ContextDoc>>(
      await ownerApi('GET', `/work-contexts/product/${product.id}/documents`),
      200,
    );
    expect(all.data.map((row) => row.source)).toEqual(
      expect.arrayContaining(['direct', 'via_feature']),
    );
    expect(all.data.find((row) => row.viaFeature)?.featureId).toBe(feature.id);

    const removed = await ownerApi(
      'DELETE',
      `/work-contexts/product/${product.id}/documents/${linked.id}`,
    );
    expect(removed.status).toBe(204);
    expect((await api(target(), 'GET', `/v1/workspace/assets/${asset.id}`, { cookie: owner.cookie })).status).toBe(200);
    const afterUnlink = await json<Page<ContextDoc>>(
      await ownerApi('GET', `/work-contexts/product/${product.id}/documents`),
      200,
    );
    expect(afterUnlink.data.some((row) => row.isDirect)).toBe(false);
    expect(afterUnlink.data.some((row) => row.viaFeature)).toBe(true);
  });

  test('capture replays, dedupes meeting actions across actors, and rejects hidden destination/source', async () => {
    const { orgId, owner, member, admin } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const meeting: MeetingDetail = await createMeeting(target(), owner, {
      kind: 'instant',
      title: 'Launch sync',
      participantIds: [member.userId],
    });
    const actionPart = Bun.randomUUIDv7();
    const source: ResourceRef = {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: meeting.id,
      partType: 'action_item',
      partId: actionPart,
      revisionId: null,
    };
    const captureId = Bun.randomUUIDv7();
    const key = Bun.randomUUIDv7();
    const body = captureBody(captureId, source, member.userId, null);
    const created = await json<CaptureResult>(
      await ownerApi('POST', '/work-captures', body, key),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({ targetKind: 'work_item', version: 1 });

    const replay = await json<CaptureResult>(
      await ownerApi('POST', '/work-captures', body, key),
      201,
    );
    expect(replay).toEqual(created);

    // Another participant pushing the same action with a new key/captureId gets the existing target.
    const sameAction = await json<CaptureResult>(
      await memberApi(
        'POST',
        '/work-captures',
        captureBody(Bun.randomUUIDv7(), source, member.userId, null),
        Bun.randomUUIDv7(),
      ),
      200,
    );
    expect(sameAction.targetId).toBe(created.targetId);

    // Hidden source actor cannot capture or discover the meeting action.
    await expectErrorEnvelope(
      await workApi(target(), admin)(
        'POST',
        '/work-captures',
        captureBody(Bun.randomUUIDv7(), { ...source, partId: Bun.randomUUIDv7() }, admin.userId, null),
      ),
      'not_found',
    );
    await expectErrorEnvelope(
      await workApi(target(), admin)(
        'POST',
        '/work-captures',
        body,
        Bun.randomUUIDv7(),
      ),
      'not_found',
    );

    // A destination project hidden from the actor returns 404 not_found, matching a missing project.
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', newProject(owner.userId)),
      201,
    );
    await expectErrorEnvelope(
      await memberApi(
        'POST',
        '/work-captures',
        captureBody(
          Bun.randomUUIDv7(),
          { ...source, partId: Bun.randomUUIDv7() },
          member.userId,
          privateProject.id,
        ),
        Bun.randomUUIDv7(),
      ),
      'not_found',
    );
    await expectErrorEnvelope(
      await memberApi(
        'POST',
        '/work-captures',
        captureBody(
          Bun.randomUUIDv7(),
          { ...source, partId: Bun.randomUUIDv7() },
          member.userId,
          Bun.randomUUIDv7(),
        ),
        Bun.randomUUIDv7(),
      ),
      'not_found',
    );

    const originLinks = await json<Page<ResourceLink>>(
      await ownerApi('GET', `/work-items/${created.targetId}/resource-links`),
      200,
    );
    expect(originLinks.data.filter((row) => row.relation === 'origin')).toHaveLength(1);
    expect(originLinks.data[0].source?.partId).toBe(actionPart);
  });

  test('Base report filters ACL before grouping, is read-only, and Calendar markers stay authorized', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const team = await createTeam(target(), owner, {
      name: 'Marketing',
      leadId: owner.userId,
      memberIds: [owner.userId],
    });
    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), visibility: 'company' }),
      201,
    );
    const item = await json<WorkRow>(
      await ownerApi('POST', '/work-items', {
        ...newItem(owner.userId),
        projectId: project.id,
        teamId: team.id,
        dueOn: '2026-12-11',
        publishOn: '2026-12-15',
      }),
      201,
    );
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), key: 'PRIV' }),
      201,
    );
    const hiddenItem = await json<WorkRow>(
      await ownerApi('POST', '/work-items', {
        ...newItem(owner.userId),
        projectId: privateProject.id,
        title: 'Secret launch',
        dueOn: '2026-12-11',
      }),
      201,
    );

    const grouped = await json<Page<{ team?: string; count?: number }>>(
      await memberApi(
        'GET',
        `/base/sources/work/items?focusKind=project&focusId=${project.id}&groupBy=team`,
      ),
      200,
    );
    expect(grouped.nextCursor).toBeNull();
    expect(grouped.data).toEqual([{ team: 'Marketing', count: 1 }]);

    const unfiltered = await json<Page<{ id?: string }>>(
      await memberApi('GET', '/base/sources/work/items?fields=id'),
      200,
    );
    const visibleIds = unfiltered.data.map((row) => row.id);
    expect(visibleIds).toContain(item.id);
    expect(visibleIds).not.toContain(hiddenItem.id);

    await expectErrorEnvelope(
      await memberApi(
        'GET',
        `/base/sources/work/items?focusKind=project&focusId=${privateProject.id}`,
      ),
      'not_found',
    );

    // Base write-through is rejected even for a Work editor.
    await expectErrorEnvelope(
      await ownerApi('POST', '/base/sources/work/items', {
        id: item.id,
        title: 'Changed from Base',
      }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/base/sources/work/items/${item.id}`, { title: 'Changed from Base' }),
      'permission_denied',
    );
    const unchanged = await json<WorkRow & { title: string }>(
      await ownerApi('GET', `/work-items/${item.id}`),
      200,
    );
    expect(unchanged.title).toBe('Review onboarding copy');
    expect(unchanged.version).toBe(item.version);

    const markers = await json<Page<{ itemId: string; markerKind: string; dateOn: string }>>(
      await memberApi('GET', '/work-calendar-markers?fromOn=2026-12-11&toOn=2026-12-15'),
      200,
    );
    expect(markers.nextCursor).toBeNull();
    expect(
      markers.data.map((row) => `${row.itemId}:${row.markerKind}:${row.dateOn}`).sort(),
    ).toEqual(
      [
        `${item.id}:deadline:2026-12-11`,
        `${item.id}:publication:2026-12-15`,
      ].sort(),
    );
    expect(markers.data.some((row) => row.itemId === hiddenItem.id)).toBe(false);

    await expectErrorEnvelope(
      await memberApi('GET', '/work-calendar-markers?fromOn=2026-12-15&toOn=2026-12-11'),
      'invalid_request',
    );
  });
});
