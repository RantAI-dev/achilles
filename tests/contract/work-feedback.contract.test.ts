import { workFixtures } from './work-fixtures.ts';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles } from './org-fixtures.ts';
import { newProduct, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface RequestStep {
  id: string;
  revision: number;
  name: string;
  status: string;
}

interface WorkRequestRow {
  id: string;
  requestNumber: string;
  serviceId: string;
  title: string;
  description: string;
  reporterId: string;
  projectId: string | null;
  destinationTeamId: string | null;
  priority: string;
  answers: Record<string, unknown>;
  sourceKind: string | null;
  sourceId: string | null;
  decisionStatus: string;
  decisionReason: string | null;
  reviewerId: string | null;
  fulfillmentMode: string;
  fulfillmentStatus: string;
  resultItemId: string | null;
  hasResultAccess: boolean;
  version: number;
  steps: RequestStep[];
}

interface ProductRow {
  id: string;
  version: number;
  visibility: string;
  memberIds: string[];
}

interface OpportunityRow {
  id: string;
  productId: string;
  ownerId: string;
  problem: string;
  evidenceContext: string;
  sourceSummary: string;
  priority: string;
  horizon: string;
  stage: string;
  evidenceCount: number;
  featureIds: string[];
  projectIds: string[];
  requiredItemIds: string[];
}

interface EvidenceRow {
  id: string;
  opportunityId: string;
  productId: string;
  sourceKind: string;
  sourceId: string;
  sourceModule: string | null;
  resourceType: string | null;
  resourceId: string | null;
  senderLabel: string;
  summary: string;
  actorId: string;
}

describeContract('tasks', (target) => {
  const { taskRowsForOrg } = workFixtures(target);

  test('product feedback records Discovery evidence with no approval, task or membership', async () => {
    const { orgId, owner, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);
    const product = await json<WorkRow>(await ownerApi('POST', '/products', newProduct(owner.userId)), 201);

    const body = {
      serviceId: 'product_feedback',
      formVersion: 1,
      title: 'Bulk export missing',
      description: 'Customers need CSV export from the reports page.',
      answers: { productId: product.id, productName: 'Achilles' },
      projectId: null,
      destinationTeamId: null,
      priority: 'medium',
      sourceKind: 'chat',
      sourceId: 'msg-9001',
      approvers: null,
    };

    await expectErrorEnvelope(await guestApi('POST', '/requests', body), 'permission_denied');

    const createKey = Bun.randomUUIDv7();
    const created = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', body, createKey),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({
      serviceId: 'product_feedback',
      title: 'Bulk export missing',
      description: 'Customers need CSV export from the reports page.',
      reporterId: member.userId,
      projectId: null,
      destinationTeamId: null,
      decisionStatus: 'approved',
      decisionReason: null,
      reviewerId: null,
      fulfillmentMode: 'none',
      fulfillmentStatus: 'resolved',
      resultItemId: null,
      hasResultAccess: false,
      sourceKind: 'chat',
      sourceId: 'msg-9001',
      answers: { productId: product.id, productName: 'Achilles' },
      steps: [],
    });
    expect(created.requestNumber).toMatch(/^REQ-\d+$/);
    expect(created.decisionStatus).not.toBe('pending');

    // No delivery task or approval step is created at submit.
    expect(await taskRowsForOrg(orgId)).toHaveLength(0);

    const opportunities = await json<{ data: OpportunityRow[] }>(
      await ownerApi('GET', `/products/${product.id}/opportunities`),
      200,
    );
    expect(opportunities.data).toHaveLength(1);
    const opportunity = opportunities.data[0]!;
    expectCamelCaseKeys(opportunity);
    expect(opportunity).toMatchObject({
      productId: product.id,
      ownerId: member.userId,
      problem: 'Bulk export missing',
      evidenceContext: 'Customers need CSV export from the reports page.',
      priority: 'medium',
      horizon: 'next',
      stage: 'discovery',
      evidenceCount: 1,
      featureIds: [],
      projectIds: [],
      requiredItemIds: [],
    });
    expect(opportunity.sourceSummary).toContain(created.requestNumber);

    const evidence = await json<{ data: EvidenceRow[] }>(
      await ownerApi('GET', `/opportunities/${opportunity.id}/evidence`),
      200,
    );
    expect(evidence.data).toHaveLength(1);
    const signal = evidence.data[0]!;
    expectCamelCaseKeys(signal);
    expect(signal).toMatchObject({
      opportunityId: opportunity.id,
      productId: product.id,
      sourceKind: 'chat',
      sourceId: 'msg-9001',
      sourceModule: 'requests',
      resourceType: 'work_request',
      resourceId: created.id,
      senderLabel: created.requestNumber,
      summary: 'Customers need CSV export from the reports page.',
      actorId: member.userId,
    });

    // Feedback stays out of approval inboxes and only shows in Submitted.
    const inbox = await json<{ data: WorkRequestRow[] }>(
      await ownerApi('GET', '/requests?queue=inbox'),
      200,
    );
    expect(inbox.data.map((row) => row.id)).not.toContain(created.id);
    const approvals = await json<{ data: WorkRequestRow[] }>(
      await ownerApi('GET', '/requests?queue=approvals'),
      200,
    );
    expect(approvals.data.map((row) => row.id)).not.toContain(created.id);
    const submitted = await json<{ data: WorkRequestRow[] }>(
      await memberApi('GET', '/requests?queue=submitted'),
      200,
    );
    expect(submitted.data.map((row) => row.id)).toContain(created.id);

    // Submitting feedback does not add the contributor to product membership.
    const productAfter = await json<ProductRow>(
      await ownerApi('GET', `/products/${product.id}`),
      200,
    );
    expect(productAfter.memberIds).not.toContain(member.userId);

    // Identical retry replays the first response without duplicating Discovery data.
    const replayed = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', body, createKey),
      201,
    );
    expect(replayed).toEqual(created);
    const opportunitiesAfter = await json<{ data: OpportunityRow[] }>(
      await ownerApi('GET', `/products/${product.id}/opportunities`),
      200,
    );
    expect(opportunitiesAfter.data.map((row) => row.id)).toEqual([opportunity.id]);
    const evidenceAfter = await json<{ data: EvidenceRow[] }>(
      await ownerApi('GET', `/opportunities/${opportunity.id}/evidence`),
      200,
    );
    expect(evidenceAfter.data.map((row) => row.id)).toEqual([signal.id]);
    expect(await taskRowsForOrg(orgId)).toHaveLength(0);
  });

  test('product feedback rejects hidden and archived products and rechecks ACL on replay', async () => {
    const { owner, member, admin } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const privateProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Secret Core',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const hiddenBody = {
      serviceId: 'product_feedback',
      formVersion: 1,
      title: 'Hidden product feedback',
      description: 'Should not be recorded.',
      answers: { productId: privateProduct.id, productName: 'Secret Core' },
      projectId: null,
      destinationTeamId: null,
      priority: 'medium',
      sourceKind: null,
      sourceId: null,
      approvers: null,
    };
    await expectErrorEnvelope(await memberApi('POST', '/requests', hiddenBody), 'not_found');
    const privateOpportunities = await json<{ data: OpportunityRow[] }>(
      await ownerApi('GET', `/products/${privateProduct.id}/opportunities`),
      200,
    );
    expect(privateOpportunities.data).toEqual([]);
    const privateAfter = await json<ProductRow>(
      await ownerApi('GET', `/products/${privateProduct.id}`),
      200,
    );
    expect(privateAfter.memberIds).not.toContain(member.userId);

    const archivedProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Retired Product',
      }),
      201,
    );
    await json<ProductRow>(
      await ownerApi('PATCH', `/products/${archivedProduct.id}`, {
        expectedVersion: archivedProduct.version,
        changes: { isArchived: true },
      }),
      200,
    );
    await expectErrorEnvelope(
      await memberApi('POST', '/requests', {
        ...hiddenBody,
        title: 'Archived product feedback',
        answers: { productId: archivedProduct.id, productName: 'Retired Product' },
      }),
      'conflict',
    );
    const archivedOpportunities = await json<{ data: OpportunityRow[] }>(
      await ownerApi('GET', `/products/${archivedProduct.id}/opportunities`),
      200,
    );
    expect(archivedOpportunities.data).toEqual([]);

    const companyProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Achilles',
      }),
      201,
    );
    const replayKey = Bun.randomUUIDv7();
    const body = {
      ...hiddenBody,
      title: 'Visible product feedback',
      description: 'Recorded while the product is visible.',
      answers: { productId: companyProduct.id, productName: 'Achilles' },
    };
    const created = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', body, replayKey),
      201,
    );
    await json<ProductRow>(
      await ownerApi('PATCH', `/products/${companyProduct.id}`, {
        expectedVersion: companyProduct.version,
        changes: { visibility: 'private', memberIds: [] },
      }),
      200,
    );

    await expectErrorEnvelope(await workApi(target(), admin)('GET', `/requests/${created.id}`), 'not_found');
    // Replay re-checks current product visibility instead of returning the saved response.
    await expectErrorEnvelope(await memberApi('POST', '/requests', body, replayKey), 'not_found');
    const opportunities = await json<{ data: OpportunityRow[] }>(
      await ownerApi('GET', `/products/${companyProduct.id}/opportunities`),
      200,
    );
    expect(opportunities.data).toHaveLength(1);
    const opportunity = opportunities.data[0]!;
    const evidence = await json<{ data: EvidenceRow[] }>(
      await ownerApi('GET', `/opportunities/${opportunity.id}/evidence`),
      200,
    );
    expect(evidence.data).toHaveLength(1);

    // The reporter still sees a safe status without the now-hidden product metadata.
    const reporterView = await json<WorkRequestRow>(
      await memberApi('GET', `/requests/${created.id}`),
      200,
    );
    expect(reporterView).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'resolved',
      steps: [],
    });
    expect(reporterView.answers).not.toHaveProperty('productId');
    expect(reporterView.answers).not.toHaveProperty('productName');
  });
});
