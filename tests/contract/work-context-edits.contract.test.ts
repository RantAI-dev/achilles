import { expect, setDefaultTimeout, test } from 'bun:test';
import { workFixtures } from './work-fixtures.ts';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { invitedPerson, json, orgWithRoles, person } from './org-fixtures.ts';
import { newProduct, newProject, workApi } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface WorkProduct {
  id: string;
  name: string;
  visibility: string;
  ownerId: string;
  memberIds: string[];
  vision: string;
  audience: string;
  version: number;
  isArchived: boolean;
}

interface WorkProject {
  id: string;
  key: string;
  name: string;
  description: string;
  color: string;
  visibility: string;
  leadId: string;
  ownerTeamId: string | null;
  memberIds: string[];
  state: string;
  version: number;
  targetOn: string | null;
  baselineTargetOn: string | null;
  budgetAccess: 'read' | 'manage' | null;
}

interface ProductLinkView {
  id: string;
  productId: string;
  mode: string;
  itemIds: string[];
}

describeContract('tasks', (target) => {
  const { seedTask, setBudgetAccess } = workFixtures(target);
  test('product and project patches enforce validation, versions, ACLs, revocation and budget access', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);
    const outsider = await person(target(), 'owner');
    const outsiderApi = workApi(target(), outsider);

    const invited = await invitedPerson(target(), orgId);
    const product = await json<WorkProduct>(
      await ownerApi(
        'POST',
        '/products',
        { ...newProduct(owner.userId), name: 'Context Product', visibility: 'private', memberIds: [member.userId] },
      ),
      201,
    );
    expectCamelCaseKeys(product);
    await json(await memberApi('GET', `/products/${product.id}`), 200);
    await expectErrorEnvelope(await adminApi('GET', `/products/${product.id}`), 'not_found');
    await expectErrorEnvelope(await guestApi('GET', `/products/${product.id}`), 'not_found');
    await expectErrorEnvelope(await outsiderApi('GET', `/products/${product.id}`), 'not_found');
    await expectErrorEnvelope(
      await memberApi('PATCH', `/products/${product.id}`, { expectedVersion: 1, changes: { name: 'Nope' } }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/products/${product.id}`, { expectedVersion: 99, changes: { name: 'Stale' } }),
      'conflict',
    );
    const patchedProduct = await json<WorkProduct>(
      await ownerApi('PATCH', `/products/${product.id}`, {
        expectedVersion: 1,
        changes: { name: ' Context Product Renamed ', vision: 'Updated vision', memberIds: [member.userId] },
      }),
      200,
    );
    expectCamelCaseKeys(patchedProduct);
    expect(patchedProduct).toMatchObject({
      id: product.id,
      name: 'Context Product Renamed',
      vision: 'Updated vision',
      version: 2,
      isArchived: false,
    });
    expect(await target().fixtures.auditActions(orgId)).toContain('work.product_updated');
    await json(await memberApi('GET', `/products/${product.id}`), 200);

    const revokedProduct = await json<WorkProduct>(
      await ownerApi('PATCH', `/products/${product.id}`, {
        expectedVersion: 2,
        changes: { memberIds: [] },
      }),
      200,
    );
    expect(revokedProduct.version).toBe(3);
    await expectErrorEnvelope(await memberApi('GET', `/products/${product.id}`), 'not_found');

    for (const changes of [
      { name: null },
      { visibility: 'team' },
      { memberIds: [member.userId, member.userId] },
      { memberIds: [invited.userId] },
      { budgetAccess: 'manage' },
    ]) {
      await expectErrorEnvelope(
        await ownerApi('PATCH', `/products/${product.id}`, { expectedVersion: 3, changes }),
        'invalid_request',
      );
    }
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/products/${product.id}`, { expectedVersion: 3, changes: {} }),
      'invalid_request',
    );

    const productB = await json<WorkProduct>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Context Product Other' }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/products/${productB.id}`, {
        expectedVersion: 1,
        changes: { name: 'Context Product Renamed', memberIds: [member.userId] },
      }),
      'conflict',
    );
    const rolledBackProduct = await json<WorkProduct>(await ownerApi('GET', `/products/${productB.id}`), 200);
    expect(rolledBackProduct).toMatchObject({ name: 'Context Product Other', version: 1 });
    expect(rolledBackProduct.memberIds).not.toContain(member.userId);

    const project = await json<WorkProject>(
      await ownerApi(
        'POST',
        '/projects',
        {
          ...newProject(owner.userId),
          key: 'CPX',
          name: 'Context Project',
          visibility: 'private',
          memberIds: [member.userId],
        },
      ),
      201,
    );
    expectCamelCaseKeys(project);
    expect(project.budgetAccess).toBeNull();
    const memberProject = await json<WorkProject>(await memberApi('GET', `/projects/${project.id}`), 200);
    expect(memberProject.budgetAccess).toBeNull();
    await expectErrorEnvelope(await adminApi('GET', `/projects/${project.id}`), 'not_found');
    await expectErrorEnvelope(await guestApi('GET', `/projects/${project.id}`), 'not_found');
    await expectErrorEnvelope(await outsiderApi('GET', `/projects/${project.id}`), 'not_found');
    await expectErrorEnvelope(await outsiderApi('PATCH', `/projects/${project.id}`, { expectedVersion: 1, changes: { name: 'Nope' } }), 'not_found');
    await expectErrorEnvelope(
      await memberApi('PATCH', `/projects/${project.id}`, { expectedVersion: 1, changes: { name: 'Nope' } }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, { expectedVersion: 99, changes: { name: 'Stale' } }),
      'conflict',
    );

    await setBudgetAccess(orgId, project.id, member.userId, 'read');
    expect((await json<WorkProject>(await memberApi('GET', `/projects/${project.id}`), 200)).budgetAccess).toBe('read');
    await setBudgetAccess(orgId, project.id, member.userId, 'manage');
    expect((await json<WorkProject>(await memberApi('GET', `/projects/${project.id}`), 200)).budgetAccess).toBe('manage');

    const patchedProject = await json<WorkProject>(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 1,
        changes: {
          name: 'Context Project Renamed',
          description: 'Updated brief',
          color: '#112233',
          visibility: 'private',
          leadId: owner.userId,
          ownerTeamId: null,
          memberIds: [member.userId],
        },
      }),
      200,
    );
    expectCamelCaseKeys(patchedProject);
    expect(patchedProject).toMatchObject({
      id: project.id,
      key: 'CPX',
      name: 'Context Project Renamed',
      version: 2,
      leadId: owner.userId,
      targetOn: null,
      baselineTargetOn: null,
      budgetAccess: null,
    });

    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 2,
        changes: { name: 'No change', budgetAccess: 'manage' },
      }),
      'invalid_request',
    );
    for (const changes of [
      { targetOn: '2026-12-31' },
      { state: 'closed' },
      { key: 'NEW' },
      { isArchived: true },
    ]) {
      await expectErrorEnvelope(
        await ownerApi('PATCH', `/projects/${project.id}`, { expectedVersion: 2, changes }),
        'invalid_request',
      );
    }
    for (const changes of [
      { visibility: 'secret' },
      { leadId: invited.userId },
      { memberIds: [member.userId, member.userId] },
    ]) {
      await expectErrorEnvelope(
        await ownerApi('PATCH', `/projects/${project.id}`, { expectedVersion: 2, changes }),
        'invalid_request',
      );
    }
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, { expectedVersion: 2, changes: {} }),
      'invalid_request',
    );

    const revokedProject = await json<WorkProject>(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 2,
        changes: { memberIds: [] },
      }),
      200,
    );
    expect(revokedProject.version).toBe(3);
    await expectErrorEnvelope(await memberApi('GET', `/projects/${project.id}`), 'not_found');
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, { expectedVersion: 2, changes: { name: 'Stale' } }),
      'conflict',
    );

    const replayKey = Bun.randomUUIDv7();
    const replayInput = {
      ...newProject(member.userId),
      key: 'RPL',
      name: 'Replay Project',
      visibility: 'company',
    };
    const created = await json<WorkProject>(
      await workApi(target(), member)('POST', '/projects', replayInput, replayKey),
      201,
    );
    expect(created.budgetAccess).toBeNull();
    const transferred = await json<WorkProject>(
      await workApi(target(), member)('PATCH', `/projects/${created.id}`, {
        expectedVersion: 1,
        changes: { leadId: owner.userId, memberIds: [] },
      }),
      200,
    );
    expect(transferred.budgetAccess).toBeNull();
    const replayed = await json<WorkProject>(
      await workApi(target(), member)('POST', '/projects', replayInput, replayKey),
      201,
    );
    expect(replayed).toEqual(expect.objectContaining({ id: created.id, budgetAccess: null }));
    const ownerCompanyView = await json<WorkProject>(await ownerApi('GET', `/projects/${created.id}`), 200);
    expect(ownerCompanyView.budgetAccess).toBeNull();
    const adminCompanyView = await json<WorkProject>(await adminApi('GET', `/projects/${created.id}`), 200);
    expect(adminCompanyView.budgetAccess).toBeNull();
  });

  test('product links validate modes, filter ACLs before paging, and archive atomically', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);
    const outsider = await person(target(), 'owner');
    const outsiderApi = workApi(target(), outsider);

    const prodCompany = await json<WorkProduct>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Company Product' }),
      201,
    );
    const prodPrivate = await json<WorkProduct>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Private Product',
        visibility: 'private',
      }),
      201,
    );
    const project = await json<WorkProject>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'LNK',
        name: 'Link Project',
        visibility: 'private',
        memberIds: [member.userId],
      }),
      201,
    );
    const other = await json<WorkProject>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'OTH',
        name: 'Other Project',
        visibility: 'private',
      }),
      201,
    );
    const task = await seedTask(orgId, owner.userId, { projectId: project.id, key: 'CTX-project', title: 'Selected task' });
    const foreignTask = await seedTask(orgId, owner.userId, { projectId: other.id, key: 'CTX-other', title: 'Foreign task' });
    const outsiderProduct = await json<WorkProduct>(
      await outsiderApi('POST', '/products', newProduct(outsider.userId)),
      201,
    );

    const linkPath = `/projects/${project.id}/product-links`;
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: prodCompany.id, mode: 'all', itemIds: [task] }],
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: prodCompany.id, mode: 'selected', itemIds: [] }],
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [
          { productId: prodCompany.id, mode: 'all', itemIds: [] },
          { productId: prodCompany.id, mode: 'all', itemIds: [] },
        ],
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: prodCompany.id, mode: 'selected', itemIds: [task, task] }],
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: prodCompany.id, mode: 'selected', itemIds: [foreignTask] }],
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: prodCompany.id, mode: 'selected', itemIds: [Bun.randomUUIDv7()] }],
      }),
      'not_found',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [{ productId: outsiderProduct.id, mode: 'all', itemIds: [] }],
      }),
      'not_found',
    );
    await expectErrorEnvelope(await guestApi('GET', linkPath), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', linkPath), 'not_found');
    await expectErrorEnvelope(await outsiderApi('GET', linkPath), 'not_found');
    await expectErrorEnvelope(
      await outsiderApi('PUT', linkPath, { expectedVersion: 1, links: [] }),
      'not_found',
    );

    const replaced = await json<WorkProject>(
      await ownerApi('PUT', linkPath, {
        expectedVersion: 1,
        links: [
          { productId: prodCompany.id, mode: 'all', itemIds: [] },
          { productId: prodPrivate.id, mode: 'selected', itemIds: [task] },
        ],
      }),
      200,
    );
    expect(replaced).toMatchObject({ id: project.id, version: 2, budgetAccess: null });

    const links = await json<{ data: ProductLinkView[]; nextCursor: string | null }>(
      await ownerApi('GET', linkPath),
      200,
    );
    expectCamelCaseKeys(links);
    expect(links.nextCursor).toBeNull();
    expect(links.data).toHaveLength(2);
    expect(links.data.find((link) => link.productId === prodCompany.id)).toMatchObject({
      mode: 'all',
      itemIds: [],
    });
    expect(links.data.find((link) => link.productId === prodPrivate.id)).toMatchObject({
      mode: 'selected',
      itemIds: [task],
    });

    const page1 = await json<{ data: ProductLinkView[]; nextCursor: string | null }>(
      await ownerApi('GET', `${linkPath}?limit=1`),
      200,
    );
    expect(page1.data).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await json<{ data: ProductLinkView[]; nextCursor: string | null }>(
      await ownerApi('GET', `${linkPath}?limit=1&cursor=${encodeURIComponent(page1.nextCursor ?? '')}`),
      200,
    );
    expect(page2.data).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect(new Set([...page1.data, ...page2.data].map((link) => link.id)).size).toBe(2);

    const memberLinks = await json<{ data: ProductLinkView[]; nextCursor: string | null }>(
      await memberApi('GET', `${linkPath}?limit=1`),
      200,
    );
    expect(memberLinks.data).toHaveLength(1);
    expect(memberLinks.nextCursor).toBeNull();
    expect(memberLinks.data[0]?.productId).toBe(prodCompany.id);
    const memberText = JSON.stringify(memberLinks);
    expect(memberText).not.toContain(prodPrivate.id);
    expect(memberText).not.toContain(task);

    await expectErrorEnvelope(
      await ownerApi('PUT', linkPath, { expectedVersion: 1, links: [] }),
      'conflict',
    );
    const afterStale = await json<{ data: ProductLinkView[] }>(await ownerApi('GET', linkPath), 200);
    expect(afterStale.data).toHaveLength(2);

    const memberProduct = await json<WorkProduct>(
      await ownerApi('POST', '/products', {
        ...newProduct(member.userId),
        name: 'Member Owned Product',
        ownerId: member.userId,
      }),
      201,
    );
    const hiddenProduct = await json<WorkProduct>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Hidden Link Product',
        visibility: 'private',
      }),
      201,
    );
    const hiddenProject = await json<WorkProject>(
      await ownerApi('POST', '/projects', {
        ...newProject(member.userId),
        key: 'HID',
        name: 'Hidden Link Project',
        visibility: 'company',
        leadId: member.userId,
      }),
      201,
    );
    const hiddenPath = `/projects/${hiddenProject.id}/product-links`;
    await json(
      await ownerApi('PUT', hiddenPath, {
        expectedVersion: 1,
        links: [
          { productId: memberProduct.id, mode: 'all', itemIds: [] },
          { productId: hiddenProduct.id, mode: 'all', itemIds: [] },
        ],
      }),
      200,
    );
    await expectErrorEnvelope(
      await memberApi('PUT', hiddenPath, {
        expectedVersion: 2,
        links: [{ productId: memberProduct.id, mode: 'all', itemIds: [] }],
      }),
      'not_found',
    );
    expect((await json<WorkProject>(await ownerApi('GET', `/projects/${hiddenProject.id}`), 200)).version).toBe(2);
    expect((await json<{ data: ProductLinkView[] }>(await ownerApi('GET', hiddenPath), 200)).data).toHaveLength(2);

    await expectErrorEnvelope(
      await ownerApi('PATCH', `/products/${memberProduct.id}`, {
        expectedVersion: 1,
        changes: { isArchived: true },
      }),
      'conflict',
    );
    await json(await ownerApi('PUT', hiddenPath, { expectedVersion: 2, links: [] }), 200);
    const archived = await json<WorkProduct>(
      await ownerApi('PATCH', `/products/${memberProduct.id}`, {
        expectedVersion: 1,
        changes: { isArchived: true },
      }),
      200,
    );
    expect(archived).toMatchObject({ isArchived: true, version: 2 });
    await expectErrorEnvelope(
      await ownerApi('PUT', hiddenPath, {
        expectedVersion: 3,
        links: [{ productId: memberProduct.id, mode: 'all', itemIds: [] }],
      }),
      'conflict',
    );
    expect((await json<{ data: ProductLinkView[] }>(await ownerApi('GET', hiddenPath), 200)).data).toHaveLength(0);
    const restoredProduct = await json<WorkProduct>(
      await ownerApi('PATCH', `/products/${memberProduct.id}`, {
        expectedVersion: 2,
        changes: { isArchived: false },
      }),
      200,
    );
    expect(restoredProduct).toMatchObject({ isArchived: false, version: 3 });
    await json(
      await ownerApi('PUT', hiddenPath, {
        expectedVersion: 3,
        links: [{ productId: memberProduct.id, mode: 'all', itemIds: [] }],
      }),
      200,
    );

    // Active projects cannot be archived before acceptance, even by an org admin.
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${hiddenProject.id}/archive`, { expectedVersion: 4 }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${hiddenProject.id}/archive`, { expectedVersion: 4 }),
      'conflict',
    );
    expect(await json<WorkProject>(await ownerApi('GET', `/projects/${hiddenProject.id}`), 200)).toMatchObject({
      state: 'active',
      version: 4,
    });

    // Complete a deliverable and accept a real handover to a distinct recipient before archiving.
    await seedTask(orgId, member.userId, {
      projectId: hiddenProject.id,
      key: 'HID-1',
      title: 'Deliver hidden project package',
      category: 'done',
    });
    const handover = await json<{ id: string; status: string; version: number }>(
      await memberApi('POST', `/projects/${hiddenProject.id}/handovers`, {
        recipientId: owner.userId,
        summary: 'Hidden project package complete',
        proof: 'https://docs.internal/hidden-project-proof',
        riskAcceptanceNote: null,
        reviewOn: null,
      }),
      201,
    );
    expect(handover).toMatchObject({ status: 'pending', version: 1 });
    const acceptedHandover = await json<{ id: string; status: string; version: number }>(
      await ownerApi('POST', `/handovers/${handover.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        reason: 'Verified',
      }),
      200,
    );
    expect(acceptedHandover).toMatchObject({ status: 'accepted', version: 2 });
    expect(await json<WorkProject>(await ownerApi('GET', `/projects/${hiddenProject.id}`), 200)).toMatchObject({
      state: 'closed',
      version: 5,
    });

    const archiveKey = Bun.randomUUIDv7();
    const archivedProject = await json<WorkProject>(
      await ownerApi('POST', `/projects/${hiddenProject.id}/archive`, { expectedVersion: 5 }, archiveKey),
      200,
    );
    expect(archivedProject).toMatchObject({ state: 'archived', version: 6 });
    expect(
      await json<WorkProject>(
        await ownerApi('POST', `/projects/${hiddenProject.id}/archive`, { expectedVersion: 5 }, archiveKey),
        200,
      ),
    ).toMatchObject({ id: hiddenProject.id, state: 'archived', version: 6 });

    // Archived projects remain read-only.
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${hiddenProject.id}`, {
        expectedVersion: 6,
        changes: { name: 'Archived edit' },
      }),
      'conflict',
    );

    // Restore returns to Accepted (closed), not active; it stays read-only until reopened.
    const restoreKey = Bun.randomUUIDv7();
    const restoredProject = await json<WorkProject>(
      await ownerApi('POST', `/projects/${hiddenProject.id}/restore`, { expectedVersion: 6 }, restoreKey),
      200,
    );
    expect(restoredProject).toMatchObject({ state: 'closed', version: 7 });
    expect(
      await json<WorkProject>(
        await ownerApi('POST', `/projects/${hiddenProject.id}/restore`, { expectedVersion: 6 }, restoreKey),
        200,
      ),
    ).toMatchObject({ id: hiddenProject.id, state: 'closed', version: 7 });
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${hiddenProject.id}`, {
        expectedVersion: 7,
        changes: { name: 'Restored read-only edit' },
      }),
      'conflict',
    );

    // Reopening requires a reason and is separate from restore.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${hiddenProject.id}/reopen`, { expectedVersion: 7, reason: '   ' }),
      'invalid_request',
    );
    const reopenKey = Bun.randomUUIDv7();
    const reopenedProject = await json<WorkProject>(
      await ownerApi('POST', `/projects/${hiddenProject.id}/reopen`, {
        expectedVersion: 7,
        reason: 'Post-acceptance defect found',
      }, reopenKey),
      200,
    );
    expect(reopenedProject).toMatchObject({ state: 'active', version: 8 });
    expect(
      await json<WorkProject>(
        await ownerApi('POST', `/projects/${hiddenProject.id}/reopen`, {
          expectedVersion: 7,
          reason: 'Post-acceptance defect found',
        }, reopenKey),
        200,
      ),
    ).toMatchObject({ id: hiddenProject.id, state: 'active', version: 8 });
    const handovers = await json<{ data: Array<{ status: string }> }>(
      await ownerApi('GET', `/projects/${hiddenProject.id}/handovers`),
      200,
    );
    expect(handovers.data.map((row) => row.status)).toEqual(['accepted']);

    const renamedProject = await json<WorkProject>(
      await ownerApi('PATCH', `/projects/${hiddenProject.id}`, {
        expectedVersion: 8,
        changes: { name: 'Restored Project' },
      }),
      200,
    );
    expect(renamedProject).toMatchObject({ name: 'Restored Project', state: 'active', version: 9 });
  });
});
