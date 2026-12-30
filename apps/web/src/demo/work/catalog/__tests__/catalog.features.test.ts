import { describe, expect, test } from 'bun:test';
import { createHarness, seedItem } from './harness';

interface Area {
  id: string;
  productId: string;
  name: string;
  isDefault: boolean;
  isArchived: boolean;
  version: number;
}
interface Feature {
  id: string;
  productId: string;
  areaId: string;
  parentId: string | null;
  name: string;
  stage: string;
  version: number;
  subfeatureIds: string[];
  dependencyIds: string[];
  usedByIds: string[];
  documents: { id: string; sourceId: string; revision: string }[];
  decisions: { id: string; supersedesId: string | null; isSuperseded: boolean }[];
}

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { code: string } };
  return body.error.code;
}

describe('work catalog demo: areas and features', () => {
  test('areas, two-level hierarchy, move promotion and atomic idempotent merge', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const product = h.product(owner.orgId, owner.userId);

    const general = await h.json<Area>(
      await h.call('POST', `/v1/products/${product.id}/areas`, owner, {
        body: { name: 'General', isDefault: true },
      }),
      201,
    );
    expect(general.isDefault).toBe(true);
    const productivity = await h.json<Area>(
      await h.call('POST', `/v1/products/${product.id}/areas`, owner, {
        body: { name: 'Productivity', description: 'Core work' },
      }),
      201,
    );
    await expect(errorCode(await h.call('DELETE', `/v1/product-areas/${general.id}?expectedVersion=1`, owner))).resolves.toBe('conflict');
    await expect(
      errorCode(
        await h.call('POST', `/v1/product-areas/${general.id}/merge`, owner, {
          body: { expectedVersion: 1, targetAreaId: productivity.id },
        }),
      ),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(
        await h.call('POST', `/v1/products/${product.id}/areas`, owner, { body: { name: ' productivity ' } }),
      ),
    ).resolves.toBe('conflict');

    const root = await h.json<Feature>(
      await h.call('POST', `/v1/products/${product.id}/features`, owner, {
        body: { name: 'Work', areaId: productivity.id },
      }),
      201,
    );
    await expect(
      errorCode(
        await h.call('POST', `/v1/products/${product.id}/features`, owner, {
          body: { name: '  work ', areaId: productivity.id },
        }),
      ),
    ).resolves.toBe('conflict');
    const sub = await h.json<Feature>(
      await h.call('POST', `/v1/products/${product.id}/features`, owner, {
        body: { name: 'Task Management', areaId: productivity.id, parentId: root.id },
      }),
      201,
    );
    await expect(
      errorCode(
        await h.call('POST', `/v1/products/${product.id}/features`, owner, {
          body: { name: 'Too deep', areaId: productivity.id, parentId: sub.id },
        }),
      ),
    ).resolves.toBe('conflict');
    const renamed = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${sub.id}`, owner, {
        body: { expectedVersion: 1, name: 'Tasks Core' },
      }),
      200,
    );
    expect(renamed.name).toBe('Tasks Core');
    const rootDetail = await h.json<Feature>(await h.call('GET', `/v1/features/${root.id}`, owner), 200);
    expect(rootDetail.subfeatureIds).toEqual([sub.id]);

    const moved = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${root.id}`, owner, {
        body: { expectedVersion: 1, areaId: general.id },
      }),
      200,
    );
    expect(moved.areaId).toBe(general.id);
    const childAfterMove = await h.json<Feature>(await h.call('GET', `/v1/features/${sub.id}`, owner), 200);
    expect(childAfterMove.areaId).toBe(general.id);
    expect(childAfterMove.version).toBe(3);
    const promoted = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${sub.id}`, owner, {
        body: { expectedVersion: childAfterMove.version, parentId: null },
      }),
      200,
    );
    expect(promoted.parentId).toBeNull();

    const extra = await h.json<Feature>(
      await h.call('POST', `/v1/products/${product.id}/features`, owner, {
        body: { name: 'Board', areaId: productivity.id },
      }),
      201,
    );
    const mergeBody = { expectedVersion: 1, targetAreaId: general.id };
    const key = Bun.randomUUIDv7();
    const merged = await h.json<Area>(
      await h.call('POST', `/v1/product-areas/${productivity.id}/merge`, owner, { body: mergeBody, key }),
      200,
    );
    expect(merged.id).toBe(general.id);
    const replayed = await h.json<Area>(
      await h.call('POST', `/v1/product-areas/${productivity.id}/merge`, owner, { body: mergeBody, key }),
      200,
    );
    expect(replayed).toEqual(merged);
    await expect(
      errorCode(
        await h.call('POST', `/v1/product-areas/${productivity.id}/merge`, owner, {
          body: { expectedVersion: 2, targetAreaId: general.id },
          key,
        }),
      ),
    ).resolves.toBe('conflict');
    const extraAfter = await h.json<Feature>(await h.call('GET', `/v1/features/${extra.id}`, owner), 200);
    expect(extraAfter.areaId).toBe(general.id);
    const list = await h.json<{ data: Area[] }>(
      await h.call('GET', `/v1/products/${product.id}/areas?includeArchived=true`, owner),
      200,
    );
    expect(list.data.map((area) => area.id).sort()).toEqual([general.id, productivity.id].sort());
    expect(list.data.find((area) => area.id === productivity.id)?.isArchived).toBe(true);
  });

  test('dependencies, lifecycle transitions, retirement blockers and feature refs', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const member = await h.person('member', owner.orgId);
    const prodA = h.product(owner.orgId, owner.userId);
    const prodB = h.product(owner.orgId, owner.userId, { name: 'Identity' });
    const featA = await h.json<Feature>(
      await h.call('POST', `/v1/products/${prodA.id}/features`, owner, {
        body: { name: 'Task Management', stage: 'live' },
      }),
      201,
    );
    const featB = await h.json<Feature>(
      await h.call('POST', `/v1/products/${prodB.id}/features`, owner, {
        body: { name: 'Team Management', ownerId: member.userId, stage: 'live' },
      }),
      201,
    );
    const featC = await h.json<Feature>(
      await h.call('POST', `/v1/products/${prodB.id}/features`, owner, {
        body: { name: 'Directory Sync', dependencyIds: [featA.id] },
      }),
      201,
    );
    const linked = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${featA.id}`, owner, {
        body: { expectedVersion: 1, dependencyIds: [featB.id] },
      }),
      200,
    );
    expect(linked.dependencyIds).toEqual([featB.id]);
    const bDetail = await h.json<Feature>(await h.call('GET', `/v1/features/${featB.id}`, owner), 200);
    expect(bDetail.usedByIds).toEqual([featA.id]);
    await expect(
      errorCode(await h.call('PATCH', `/v1/features/${featB.id}`, owner, { body: { expectedVersion: 1, dependencyIds: [featB.id] } })),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(await h.call('PATCH', `/v1/features/${featB.id}`, owner, { body: { expectedVersion: 1, dependencyIds: [featC.id] } })),
    ).resolves.toBe('conflict');

    await expect(
      errorCode(await h.call('PATCH', `/v1/features/${featB.id}`, owner, { body: { expectedVersion: 1, stage: 'deprecated' } })),
    ).resolves.toBe('invalid_request');
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/features/${featB.id}`, owner, {
          body: { expectedVersion: 1, stage: 'deprecated', stageReason: 'Replaced by v2' },
        }),
      ),
    ).resolves.toBe('invalid_request');
    const deprecated = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${featB.id}`, owner, {
        body: {
          expectedVersion: 1,
          stage: 'deprecated',
          stageReason: 'Replaced by v2',
          effectiveOn: '2026-12-31',
          migrationMessage: 'Use Teams v2',
        },
      }),
      200,
    );
    expect(deprecated.stage).toBe('deprecated');
    await expect(
      errorCode(await h.call('PATCH', `/v1/features/${featB.id}`, owner, { body: { expectedVersion: deprecated.version, stage: 'retired' } })),
    ).resolves.toBe('conflict');
    await h.json(
      await h.call('PATCH', `/v1/features/${featA.id}`, owner, {
        body: { expectedVersion: linked.version, dependencyIds: [] },
      }),
      200,
    );
    const open = seedItem(h.store, owner.orgId, owner.userId, {
      title: 'Open work',
      category: 'in_progress',
      featureIds: [featB.id],
    });
    await expect(
      errorCode(await h.call('PATCH', `/v1/features/${featB.id}`, owner, { body: { expectedVersion: deprecated.version, stage: 'retired' } })),
    ).resolves.toBe('conflict');
    open.category = 'done';
    const retired = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${featB.id}`, owner, {
        body: { expectedVersion: deprecated.version, stage: 'retired' },
      }),
      200,
    );
    expect(retired.stage).toBe('retired');
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/features/${featB.id}`, member, {
          body: { expectedVersion: retired.version, stage: 'deprecated', stageReason: 'Need patch' },
        }),
      ),
    ).resolves.toBe('permission_denied');
    const restored = await h.json<Feature>(
      await h.call('PATCH', `/v1/features/${featB.id}`, owner, {
        body: { expectedVersion: retired.version, stage: 'deprecated', stageReason: 'Security window' },
      }),
      200,
    );
    expect(restored.stage).toBe('deprecated');

    const seedAsset = (orgId: string, ownerId: string, title: string, trashed = false) => {
      const id = Bun.randomUUIDv7();
      const now = h.store.nowIso();
      h.store.workspace.assets.set(id, {
        id,
        orgId,
        kind: 'doc',
        title,
        ownerId,
        spaceId: null,
        trashedAt: trashed ? now : null,
        purgeAt: null,
        currentFileVersionId: null,
        aiExcluded: false,
        createdAt: now,
        updatedAt: now,
      });
      return id;
    };

    const assetId = seedAsset(owner.orgId, owner.userId, 'RFC-1');
    const docKey = Bun.randomUUIDv7();
    const docBody = { sourceId: assetId, revision: 'r1', title: 'Spoofed' };
    const doc = await h.json<{ id: string; sourceId: string; revision: string; title: string }>(
      await h.call('POST', `/v1/features/${featA.id}/documents`, owner, { body: docBody, key: docKey }),
      201,
    );
    expect(doc.title).toBe('RFC-1');
    expect(
      await h.json(
        await h.call('POST', `/v1/features/${featA.id}/documents`, owner, { body: docBody, key: docKey }),
        201,
      ),
    ).toEqual(doc);
    await expect(
      errorCode(await h.call('POST', `/v1/features/${featA.id}/documents`, owner, { body: docBody })),
    ).resolves.toBe('conflict');

    // Renamed asset reflects live title on list, detail, and replay.
    h.store.workspace.assets.get(assetId)!.title = 'RFC-1 renamed';
    const replayed = await h.json<{ title: string }>(
      await h.call('POST', `/v1/features/${featA.id}/documents`, owner, { body: docBody, key: docKey }),
      201,
    );
    expect(replayed.title).toBe('RFC-1 renamed');
    const listedOwner = await h.json<{ data: Array<{ id: string; title: string }> }>(
      await h.call('GET', `/v1/features/${featA.id}/documents`, owner),
      200,
    );
    expect(listedOwner.data).toEqual([expect.objectContaining({ id: doc.id, title: 'RFC-1 renamed' })]);

    // Hidden, foreign, trashed, and missing assets all return 404 not_found.
    const memberAsset = seedAsset(owner.orgId, member.userId, 'Member secret');
    const trashedAsset = seedAsset(owner.orgId, owner.userId, 'Trashed', true);
    const outsider = await h.person('owner');
    const foreignAsset = seedAsset(outsider.orgId, outsider.userId, 'Foreign');
    for (const badId of [memberAsset, trashedAsset, foreignAsset, Bun.randomUUIDv7()]) {
      const res = await h.call('POST', `/v1/features/${featA.id}/documents`, owner, {
        body: { sourceId: badId, revision: 'r1', title: 'Ignored' },
      });
      expect(res.status).toBe(404);
      expect(await errorCode(res)).toBe('not_found');
    }

    // Member cannot see owner's private asset in list or feature detail.
    const listedMember = await h.json<{ data: unknown[] }>(
      await h.call('GET', `/v1/features/${featA.id}/documents`, member),
      200,
    );
    expect(listedMember.data).toEqual([]);
    const detailMember = await h.json<Feature>(await h.call('GET', `/v1/features/${featA.id}`, member), 200);
    expect(detailMember.documents).toEqual([]);

    // Trashing the asset hides it and blocks replay with 404 not_found.
    h.store.workspace.assets.get(assetId)!.trashedAt = h.store.nowIso();
    const replayAfterTrash = await h.call('POST', `/v1/features/${featA.id}/documents`, owner, {
      body: docBody,
      key: docKey,
    });
    expect(replayAfterTrash.status).toBe(404);
    expect(await errorCode(replayAfterTrash)).toBe('not_found');
    // Restore asset so the detail assertion below still verifies the linked doc.
    h.store.workspace.assets.get(assetId)!.trashedAt = null;
    const dec1 = await h.json<{ id: string }>(
      await h.call('POST', `/v1/features/${featA.id}/decisions`, owner, {
        body: { title: 'Use flat list', reason: 'Simpler MVP', supersedesId: null },
      }),
      201,
    );
    const dec2 = await h.json<{ id: string; supersedesId: string | null }>(
      await h.call('POST', `/v1/features/${featA.id}/decisions`, owner, {
        body: { title: 'Use two levels', reason: 'Matches taxonomy', supersedesId: dec1.id },
      }),
      201,
    );
    expect(dec2.supersedesId).toBe(dec1.id);
    const detail = await h.json<Feature>(await h.call('GET', `/v1/features/${featA.id}`, owner), 200);
    expect(detail.documents.map((row) => row.id)).toEqual([doc.id]);
    expect(detail.decisions.find((row) => row.id === dec1.id)?.isSuperseded).toBe(true);
    expect(detail.decisions.find((row) => row.id === dec2.id)?.isSuperseded).toBe(false);
  });

  test('private product, guest, hidden dependency protection and ACL recheck on replay', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const admin = await h.person('admin', owner.orgId);
    const member = await h.person('member', owner.orgId);
    const guest = await h.person('guest', owner.orgId);
    const outsider = await h.person('owner');
    const company = h.product(owner.orgId, owner.userId);
    const secret = h.product(owner.orgId, owner.userId, {
      name: 'Secret Core',
      visibility: 'private',
      memberIds: [],
    });
    const privFeat = await h.json<Feature>(
      await h.call('POST', `/v1/products/${secret.id}/features`, owner, {
        body: { name: 'Private Kernel' },
      }),
      201,
    );
    const pubFeat = await h.json<Feature>(
      await h.call('POST', `/v1/products/${company.id}/features`, owner, {
        body: { name: 'Public API', dependencyIds: [privFeat.id] },
      }),
      201,
    );
    await expect(errorCode(await h.call('GET', `/v1/products/${secret.id}/features`, admin))).resolves.toBe('not_found');
    await expect(errorCode(await h.call('GET', `/v1/features/${privFeat.id}`, admin))).resolves.toBe('not_found');
    await expect(errorCode(await h.call('GET', `/v1/features/${pubFeat.id}`, outsider))).resolves.toBe('not_found');
    await expect(errorCode(await h.call('GET', `/v1/features/${pubFeat.id}`, guest))).resolves.toBe('not_found');
    const adminView = await h.json<Feature>(await h.call('GET', `/v1/features/${pubFeat.id}`, admin), 200);
    expect(adminView.dependencyIds).toEqual([]);
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/features/${pubFeat.id}`, admin, {
          body: { expectedVersion: 1, dependencyIds: [] },
        }),
      ),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(await h.call('POST', `/v1/products/${company.id}/features`, member, { body: { name: 'Blocked' } })),
    ).resolves.toBe('permission_denied');

    const replayKey = Bun.randomUUIDv7();
    const oppBody = { problem: 'Slow search on mobile' };
    const created = await h.json<{ id: string }>(
      await h.call('POST', `/v1/products/${company.id}/opportunities`, member, { body: oppBody, key: replayKey }),
      201,
    );
    await expect(
      errorCode(
        await h.call('POST', `/v1/products/${company.id}/opportunities`, member, {
          body: { problem: 'Different body' },
          key: replayKey,
        }),
      ),
    ).resolves.toBe('conflict');
    const replayed = await h.json<{ id: string }>(
      await h.call('POST', `/v1/products/${company.id}/opportunities`, member, { body: oppBody, key: replayKey }),
      201,
    );
    expect(replayed.id).toBe(created.id);
    await h.store.contractFixtures().setMembership(owner.orgId, member.userId, { deactivated: true });
    await expect(
      errorCode(await h.call('POST', `/v1/products/${company.id}/opportunities`, member, { body: oppBody, key: replayKey })),
    ).resolves.toBe('unauthenticated');
  });
});
