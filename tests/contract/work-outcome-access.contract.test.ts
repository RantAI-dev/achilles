import { expect, setDefaultTimeout, test } from 'bun:test';

import { describeContract, expectErrorEnvelope } from './harness.ts';
import { deactivateInDb, json, orgWithRoles, person } from './org-fixtures.ts';
import { workFixtures } from './work-fixtures.ts';
import { newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

type GoalRow = { id: string; productIds: string[] };
type MetricRow = { id: string };
type InitiativeRow = {
  id: string;
  goalIds: string[];
  productIds: string[];
  projectIds: string[];
};
type ObservationRow = { id: string };
type FollowupRow = {
  id: string;
  targetKind: string;
  productId: string | null;
  opportunityId: string | null;
  workItemId: string | null;
};
type ItemRow = { id: string; projectId: string | null; assigneeId: string; title: string };
type OppRow = { id: string; stage: string };
type Page<T> = { data: T[]; nextCursor: string | null };

const goalBody = (title: string, productIds: string[]) => ({
  title,
  periodLabel: '2026-Q4',
  startsOn: '2026-10-01',
  endsOn: '2026-12-31',
  status: 'draft',
  keyResults: [],
  productIds,
  projectIds: [],
});

const metricBody = (name: string, featureId: string) => ({
  name,
  unit: 'number',
  direction: 'higher_is_better',
  baseline: 0,
  target: 10,
  featureId,
});

describeContract('tasks', (target) => {
  const { closeProject, seedTask, linkWorkProduct, unlinkWorkProduct } = workFixtures(target);

  test('record observation requires metric owner, project lead or allowed manager and denies archived', async () => {
    const { owner, admin, guest, orgId } = await orgWithRoles(target());
    const lead = await person(target(), 'member', orgId);
    const member = await person(target(), 'member', orgId);
    const reader = await person(target(), 'member', orgId);
    const ownerApi = workApi(target(), owner);
    const leadApi = workApi(target(), lead);
    const memberApi = workApi(target(), member);
    const readerApi = workApi(target(), reader);

    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(lead.userId),
        memberIds: [member.userId, reader.userId],
      }),
      201,
    );
    const metric = await json<MetricRow>(
      await leadApi('POST', '/metrics', {
        name: 'Cycle time',
        unit: 'days',
        direction: 'lower_is_better',
        baseline: 12,
        target: 6,
        projectId: project.id,
        ownerId: member.userId,
      }),
      201,
    );

    // Hidden private project metric stays 404 for an admin outside the project and for a guest.
    await expectErrorEnvelope(await workApi(target(), admin)('GET', `/metrics/${metric.id}`), 'not_found');
    await expectErrorEnvelope(await workApi(target(), admin)('POST', `/metrics/${metric.id}/observations`, {
      value: 8,
      observedOn: '2026-12-10',
    }), 'not_found');
    await expectErrorEnvelope(await workApi(target(), guest)('POST', `/metrics/${metric.id}/observations`, {
      value: 8,
      observedOn: '2026-12-10',
    }), 'not_found');

    // A project reader who is neither the metric owner nor the lead cannot record.
    await json(await readerApi('GET', `/metrics/${metric.id}`), 200);
    await expectErrorEnvelope(
      await readerApi('POST', `/metrics/${metric.id}/observations`, {
        value: 8,
        observedOn: '2026-12-10',
        learning: 'Reader attempt',
      }),
      'permission_denied',
    );

    // The metric owner can record without being the project lead.
    await json(
      await memberApi('POST', `/metrics/${metric.id}/observations`, {
        value: 8,
        observedOn: '2026-12-10',
        learning: 'Owner observation',
      }),
      201,
    );
    // The project lead can record without being the metric owner.
    await json(
      await leadApi('POST', `/metrics/${metric.id}/observations`, {
        value: 8,
        observedOn: '2026-12-10',
        learning: 'Lead observation',
      }),
      201,
    );

    // Archived projects deny recording even for the metric owner and lead.
    await closeProject(orgId, project.id);
    await json(await leadApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 2 }), 200);
    await expectErrorEnvelope(
      await memberApi('POST', `/metrics/${metric.id}/observations`, {
        value: 7,
        observedOn: '2026-12-11',
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await leadApi('POST', `/metrics/${metric.id}/observations`, {
        value: 7,
        observedOn: '2026-12-11',
      }),
      'conflict',
    );

    // A deactivated metric owner loses active membership.
    await deactivateInDb(target(), orgId, member.userId);
    await expectErrorEnvelope(
      await memberApi('POST', `/metrics/${metric.id}/observations`, {
        value: 7,
        observedOn: '2026-12-11',
      }),
      'unauthenticated',
    );
  });

  test('observation follow-up requires destination project rights and an authorized active assignee', async () => {
    const { owner, orgId } = await orgWithRoles(target());
    const member = await person(target(), 'member', orgId);
    const outsider = await person(target(), 'member', orgId);
    const ownerApi = workApi(target(), owner);

    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        visibility: 'private',
        memberIds: [member.userId],
      }),
      201,
    );
    const metric = await json<MetricRow>(
      await ownerApi('POST', '/metrics', {
        name: 'Escaped defects',
        unit: 'count',
        direction: 'lower_is_better',
        baseline: 10,
        target: 2,
        projectId: project.id,
      }),
      201,
    );
    const observation = await json<ObservationRow>(
      await ownerApi('POST', `/metrics/${metric.id}/observations`, {
        value: 4,
        observedOn: '2026-12-10',
        learning: 'Regression in export path',
      }),
      201,
    );

    // An outsider cannot be assigned to a task inside a private project.
    await expectErrorEnvelope(
      await ownerApi('POST', `/observations/${observation.id}/follow-ups`, {
        productId: null,
        title: 'Fix export regression',
        ownerId: outsider.userId,
      }),
      'conflict',
    );

    // A project reader can be the assignee.
    const followup = await json<FollowupRow>(
      await ownerApi('POST', `/observations/${observation.id}/follow-ups`, {
        productId: null,
        title: 'Fix export regression',
        ownerId: member.userId,
      }),
      201,
    );
    expect(followup.targetKind).toBe('work_item');
    expect(followup.workItemId).toBeTruthy();
    const item = await json<ItemRow>(
      await ownerApi('GET', `/work-items/${followup.workItemId}`),
      200,
    );
    expect(item).toMatchObject({ projectId: project.id, assigneeId: member.userId });

    // Observations stay allowed on closed projects, but creating a project task does not.
    await closeProject(owner.orgId, project.id);
    const closedObservation = await json<ObservationRow>(
      await ownerApi('POST', `/metrics/${metric.id}/observations`, {
        value: 3,
        observedOn: '2026-12-11',
        learning: 'Follow-up after handover',
      }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/observations/${closedObservation.id}/follow-ups`, {
        productId: null,
        title: 'Task on closed project',
      }),
      'conflict',
    );
  });

  test('initiatives hide exclusively private contexts and redact hidden linked ids', async () => {
    const { owner, guest, orgId } = await orgWithRoles(target());
    const member = await person(target(), 'member', orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const privateProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Private Product',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const publicProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Public Product' }),
      201,
    );
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const publicProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'PUB',
        name: 'Public Project',
        visibility: 'company',
      }),
      201,
    );
    const privateGoal = await json<GoalRow>(
      await ownerApi('POST', '/goals', goalBody('Private objective', [privateProduct.id])),
      201,
    );
    const publicGoal = await json<GoalRow>(
      await ownerApi('POST', '/goals', goalBody('Public objective', [publicProduct.id])),
      201,
    );

    const privateOnly = await json<InitiativeRow>(
      await ownerApi('POST', '/initiatives', {
        title: 'Private initiative',
        status: 'active',
        goalIds: [privateGoal.id],
        productIds: [privateProduct.id],
        projectIds: [privateProject.id],
      }),
      201,
    );
    const mixed = await json<InitiativeRow>(
      await ownerApi('POST', '/initiatives', {
        title: 'Mixed initiative',
        status: 'active',
        goalIds: [privateGoal.id, publicGoal.id],
        productIds: [privateProduct.id, publicProduct.id],
        projectIds: [privateProject.id, publicProject.id],
      }),
      201,
    );
    expect(mixed.productIds).toContain(privateProduct.id);
    const unlinked = await json<InitiativeRow>(
      await ownerApi('POST', '/initiatives', {
        title: 'Org-wide initiative',
        status: 'planned',
      }),
      201,
    );

    await expectErrorEnvelope(await memberApi('GET', `/initiatives/${privateOnly.id}`), 'not_found');
    const mixedView = await json<InitiativeRow>(await memberApi('GET', `/initiatives/${mixed.id}`), 200);
    expect(mixedView.goalIds).toEqual([publicGoal.id]);
    expect(mixedView.productIds).toEqual([publicProduct.id]);
    expect(mixedView.projectIds).toEqual([publicProject.id]);
    await json(await memberApi('GET', `/initiatives/${unlinked.id}`), 200);

    const listed = await json<Page<InitiativeRow>>(
      await memberApi('GET', '/initiatives?limit=50'),
      200,
    );
    const ids = listed.data.map((row) => row.id);
    expect(ids).toContain(mixed.id);
    expect(ids).toContain(unlinked.id);
    expect(ids).not.toContain(privateOnly.id);

    await expectErrorEnvelope(await workApi(target(), guest)('GET', `/initiatives/${mixed.id}`), 'not_found');
    const guestList = await json<Page<InitiativeRow>>(
      await workApi(target(), guest)('GET', '/initiatives'),
      200,
    );
    expect(guestList).toEqual({ data: [], nextCursor: null });
  });

  test('filtered goals and metrics continue scanning hidden rows and preserve cursors', async () => {
    const { owner, orgId } = await orgWithRoles(target());
    const member = await person(target(), 'member', orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const privateProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Private Product',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const publicProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Public Product' }),
      201,
    );
    const privateFeature = await json<{ id: string }>(
      await ownerApi('POST', `/products/${privateProduct.id}/features`, { name: 'Private feature' }),
      201,
    );
    const publicFeature = await json<{ id: string }>(
      await ownerApi('POST', `/products/${publicProduct.id}/features`, { name: 'Public feature' }),
      201,
    );

    for (let i = 0; i < 5; i += 1) {
      await json<GoalRow>(
        await ownerApi('POST', '/goals', goalBody(`Hidden goal ${i}`, [privateProduct.id])),
        201,
      );
    }
    const visibleGoal1 = await json<GoalRow>(
      await ownerApi('POST', '/goals', goalBody('Visible goal 1', [publicProduct.id])),
      201,
    );
    for (let i = 0; i < 5; i += 1) {
      await json<GoalRow>(
        await ownerApi('POST', '/goals', goalBody(`Hidden middle goal ${i}`, [privateProduct.id])),
        201,
      );
    }
    const visibleGoal2 = await json<GoalRow>(
      await ownerApi('POST', '/goals', goalBody('Visible goal 2', [publicProduct.id])),
      201,
    );

    const goalPage1 = await json<Page<GoalRow>>(await memberApi('GET', '/goals?limit=1'), 200);
    expect(goalPage1.data.map((row) => row.id)).toEqual([visibleGoal1.id]);
    expect(goalPage1.nextCursor).toBe(visibleGoal1.id);
    const goalPage2 = await json<Page<GoalRow>>(
      await memberApi('GET', `/goals?limit=1&cursor=${encodeURIComponent(goalPage1.nextCursor ?? '')}`),
      200,
    );
    expect(goalPage2.data.map((row) => row.id)).toEqual([visibleGoal2.id]);
    expect(goalPage2.nextCursor).toBeNull();

    for (let i = 0; i < 5; i += 1) {
      await json<MetricRow>(
        await ownerApi('POST', '/metrics', metricBody(`Hidden metric ${i}`, privateFeature.id)),
        201,
      );
    }
    const visibleMetric1 = await json<MetricRow>(
      await ownerApi('POST', '/metrics', metricBody('Visible metric 1', publicFeature.id)),
      201,
    );
    for (let i = 0; i < 5; i += 1) {
      await json<MetricRow>(
        await ownerApi('POST', '/metrics', metricBody(`Hidden middle metric ${i}`, privateFeature.id)),
        201,
      );
    }
    const visibleMetric2 = await json<MetricRow>(
      await ownerApi('POST', '/metrics', metricBody('Visible metric 2', publicFeature.id)),
      201,
    );

    const metricPage1 = await json<Page<MetricRow>>(await memberApi('GET', '/metrics?limit=1'), 200);
    expect(metricPage1.data.map((row) => row.id)).toEqual([visibleMetric1.id]);
    expect(metricPage1.nextCursor).toBe(visibleMetric1.id);
    const metricPage2 = await json<Page<MetricRow>>(
      await memberApi('GET', `/metrics?limit=1&cursor=${encodeURIComponent(metricPage1.nextCursor ?? '')}`),
      200,
    );
    expect(metricPage2.data.map((row) => row.id)).toEqual([visibleMetric2.id]);
    expect(metricPage2.nextCursor).toBeNull();
  });

  test('filtered initiatives and opportunities continue scanning hidden rows and preserve cursors', async () => {
    const { owner, orgId } = await orgWithRoles(target());
    const member = await person(target(), 'member', orgId);
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const privateProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Private Product',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const publicProduct = await json<WorkRow>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Public Product' }),
      201,
    );

    for (let i = 0; i < 9; i += 1) {
      await json<InitiativeRow>(
        await ownerApi('POST', '/initiatives', {
          title: `Hidden initiative ${i}`,
          status: 'planned',
          productIds: [privateProduct.id],
        }),
        201,
      );
    }
    const visibleInitiative = await json<InitiativeRow>(
      await ownerApi('POST', '/initiatives', {
        title: 'Visible initiative',
        status: 'active',
        productIds: [publicProduct.id],
      }),
      201,
    );
    const initiativePage = await json<Page<InitiativeRow>>(
      await memberApi('GET', '/initiatives?limit=1'),
      200,
    );
    expect(initiativePage.data.map((row) => row.id)).toEqual([visibleInitiative.id]);
    expect(initiativePage.nextCursor).toBeNull();

    const stayItem = await seedTask(owner.orgId, owner.userId, {
      key: 'WRK-200',
      title: 'Keeps attribution',
      projectId: null,
    });
    await linkWorkProduct(owner.orgId, stayItem, publicProduct.id);
    for (let i = 0; i < 8; i += 1) {
      const opp = await json<OppRow>(
        await ownerApi('POST', `/products/${publicProduct.id}/opportunities`, {
          problem: `In delivery opportunity ${i}`,
          requiredItemIds: [stayItem],
        }),
        201,
      );
      expect(opp.stage).toBe('in_delivery');
    }

    const relinkItem1 = await seedTask(owner.orgId, owner.userId, {
      key: 'WRK-201',
      title: 'Loses attribution 1',
      projectId: null,
    });
    const relinkItem2 = await seedTask(owner.orgId, owner.userId, {
      key: 'WRK-202',
      title: 'Loses attribution 2',
      projectId: null,
    });
    await linkWorkProduct(owner.orgId, relinkItem1, publicProduct.id);
    await linkWorkProduct(owner.orgId, relinkItem2, publicProduct.id);
    const relinkOpp1 = await json<OppRow>(
      await ownerApi('POST', `/products/${publicProduct.id}/opportunities`, {
        problem: 'Needs relink 1',
        requiredItemIds: [relinkItem1],
      }),
      201,
    );
    const relinkOpp2 = await json<OppRow>(
      await ownerApi('POST', `/products/${publicProduct.id}/opportunities`, {
        problem: 'Needs relink 2',
        requiredItemIds: [relinkItem2],
      }),
      201,
    );
    await unlinkWorkProduct(owner.orgId, relinkItem1, publicProduct.id);
    await unlinkWorkProduct(owner.orgId, relinkItem2, publicProduct.id);

    const oppPage1 = await json<Page<OppRow>>(
      await ownerApi('GET', `/products/${publicProduct.id}/opportunities?stage=needs_relink&limit=1`),
      200,
    );
    expect(oppPage1.data.map((row) => row.id)).toEqual([relinkOpp1.id]);
    expect(oppPage1.nextCursor).toBe(relinkOpp1.id);
    const oppPage2 = await json<Page<OppRow>>(
      await ownerApi(
        'GET',
        `/products/${publicProduct.id}/opportunities?stage=needs_relink&limit=1&cursor=${encodeURIComponent(oppPage1.nextCursor ?? '')}`,
      ),
      200,
    );
    expect(oppPage2.data.map((row) => row.id)).toEqual([relinkOpp2.id]);
    expect(oppPage2.nextCursor).toBeNull();
  });
});
