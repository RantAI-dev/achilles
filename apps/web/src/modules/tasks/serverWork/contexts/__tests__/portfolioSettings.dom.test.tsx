import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ServerDestination } from '../../contract';
import { ServerContexts } from '../index';
import {
  fail,
  mountServerContexts,
  ok,
  OWNER,
  MEMBER,
} from './harness';

afterEach(() => {
  window.history.replaceState(null, '', '/tasks');
});

const PRODUCT_1 = {
  id: 'prod-1',
  name: 'Alpha Product',
  vision: 'Vision A',
  audience: 'Developers',
  visibility: 'company',
  ownerId: OWNER.id,
  memberIds: [OWNER.id],
  version: 1,
  isArchived: false,
};

const PRODUCT_2 = {
  id: 'prod-2',
  name: 'Beta Product',
  vision: 'Vision B',
  audience: 'Operators',
  visibility: 'private',
  ownerId: OWNER.id,
  memberIds: [OWNER.id],
  version: 2,
  isArchived: false,
};

const PRODUCT_ARCHIVED = {
  id: 'prod-3',
  name: 'Archived Product',
  vision: '',
  audience: '',
  visibility: 'company',
  ownerId: OWNER.id,
  memberIds: [OWNER.id],
  version: 4,
  isArchived: true,
};

const PROJECT_1 = {
  id: 'prj-1',
  key: 'ALP',
  name: 'Apollo Launch',
  description: 'Launch the product',
  color: '#2563eb',
  visibility: 'company',
  leadId: OWNER.id,
  ownerTeamId: 't-alpha',
  memberIds: [OWNER.id],
  state: 'active',
  version: 1,
  targetOn: null,
  baselineTargetOn: null,
  budgetAccess: 'manage',
};

const PROJECT_ARCHIVED = {
  ...PROJECT_1,
  id: 'prj-old',
  key: 'OLD',
  name: 'Old Project',
  state: 'archived',
};

const WORK_ITEMS = [
  {
    id: 'it-1',
    key: 'ALP-1',
    title: 'Ship app',
    typeKey: 'task',
    category: 'todo',
    assigneeId: OWNER.id,
    reporterId: OWNER.id,
    priority: 'medium',
    projectId: 'prj-1',
    labels: [],
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    version: 1,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
  },
  {
    id: 'it-2',
    key: 'ALP-2',
    title: 'Polish release',
    typeKey: 'task',
    category: 'todo',
    assigneeId: OWNER.id,
    reporterId: OWNER.id,
    priority: 'medium',
    projectId: 'prj-1',
    labels: [],
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    version: 1,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
  },
];

it('loads paginated portfolio, filters search/archive, retries product creation with one key and links explicit products', async () => {
  const destinations: ServerDestination[] = [];
  let productAttempts = 0;
  const createdProduct = {
    ...PRODUCT_2,
    id: 'prod-created',
    name: 'Gamma Product',
    vision: 'Operate everything',
    audience: 'Operators',
    visibility: 'private',
    memberIds: [OWNER.id, MEMBER.id],
    version: 1,
  };
  const createdProject = {
    ...PROJECT_1,
    id: 'prj-created',
    key: 'AP2',
    name: 'Apollo Two',
    visibility: 'private',
    version: 1,
  };
  const { calls } = mountServerContexts(
    <ServerContexts view="portfolio" open={(destination) => destinations.push(destination)} />,
    {
      routes: {
        'GET /v1/products': () =>
          ok({ data: [PRODUCT_1, PRODUCT_ARCHIVED], nextCursor: 'p-next' }),
        'GET /v1/products?cursor=p-next': () => ok({ data: [PRODUCT_2], nextCursor: null }),
        'GET /v1/projects': () =>
          ok({ data: [PROJECT_1, PROJECT_ARCHIVED], nextCursor: null }),
        'POST /v1/products': (body) => {
          productAttempts += 1;
          if (productAttempts === 1) return fail(503, 'unavailable', 'Try again.');
          expect(body).toMatchObject({
            name: 'Gamma Product',
            audience: 'Operators',
            vision: 'Operate everything',
            visibility: 'private',
            ownerId: OWNER.id,
          });
          expect((body as { memberIds: string[] }).memberIds).toContain(MEMBER.id);
          return ok(createdProduct, 201);
        },
        'POST /v1/projects': (body) => {
          expect(body).toMatchObject({
            key: 'AP2',
            name: 'Apollo Two',
            visibility: 'private',
            leadId: OWNER.id,
            ownerTeamId: 't-alpha',
            color: '#6366f1',
          });
          return ok(createdProject, 201);
        },
        'PUT /v1/projects/prj-created/product-links': (body) => {
          expect(body).toEqual({
            expectedVersion: 1,
            links: [{ productId: 'prod-1', mode: 'all', itemIds: [] }],
          });
          return ok({ ...createdProject, version: 2 });
        },
      },
    },
  );

  await screen.findByText('Alpha Product');
  await screen.findByText('Beta Product');
  await screen.findByText('Apollo Launch');
  expectAbsent(screen.queryByText('Archived Product'));
  expectAbsent(screen.queryByText('Old Project'));

  fireEvent.click(screen.getByRole('button', { name: /Include archived/ }));
  await screen.findByText('Archived Product');
  await screen.findByText('Old Project');

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search portfolio' }), {
    target: { value: 'Beta' },
  });
  await waitFor(() => expectAbsent(screen.queryByText('Alpha Product')));
  expect(screen.getByText('Beta Product')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search portfolio' }), {
    target: { value: '' },
  });
  await screen.findByText('Alpha Product');

  fireEvent.click(screen.getByRole('button', { name: 'New product' }));
  fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Gamma Product' } });
  fireEvent.change(screen.getByLabelText('Audience'), { target: { value: 'Operators' } });
  fireEvent.change(screen.getByLabelText('Vision'), { target: { value: 'Operate everything' } });
  fireEvent.change(screen.getByLabelText('Visibility'), { target: { value: 'private' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /Ben Member/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Create product' }));
  await screen.findByText('Try again.');
  expect(calls.filter((call) => call.key === 'POST /v1/products')).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'Create product' }));
  await waitFor(() =>
    expect(destinations).toContainEqual({ kind: 'product', id: 'prod-created', tab: 'overview' }),
  );
  const productPosts = calls.filter((call) => call.key === 'POST /v1/products');
  expect(productPosts).toHaveLength(2);
  expect(productPosts[0]!.headers['idempotency-key']).toBeTruthy();
  expect(productPosts[1]!.headers['idempotency-key']).toBe(
    productPosts[0]!.headers['idempotency-key'],
  );

  fireEvent.click(screen.getByRole('button', { name: 'New project' }));
  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Apollo Two' } });
  fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'AP2' } });
  fireEvent.change(screen.getByLabelText('Owner team'), { target: { value: 't-alpha' } });
  fireEvent.change(screen.getByLabelText('Visibility'), { target: { value: 'private' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Alpha Product' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
  await waitFor(() =>
    expect(destinations).toContainEqual({ kind: 'project', id: 'prj-created', tab: 'overview' }),
  );
  expect(calls.some((call) => call.key === 'PUT /v1/projects/prj-created/product-links')).toBe(true);
});

it('patches product settings with expectedVersion, refreshes conflicts, keeps hidden members and archives/restores', async () => {
  const propProduct = {
    ...PRODUCT_1,
    memberIds: [OWNER.id, MEMBER.id, 'u-hidden'],
  };
  let productState = { ...propProduct };
  let patchCount = 0;
  const { calls } = mountServerContexts(
    <ServerContexts view="settings" product={propProduct} open={() => {}} />,
    {
      routes: {
        'PATCH /v1/products/prod-1': (body) => {
          const parsed = body as {
            expectedVersion: number;
            changes: { name?: string; isArchived?: boolean; memberIds?: string[] };
          };
          patchCount += 1;
          if (patchCount === 1) {
            expect(parsed).toEqual({
              expectedVersion: 1,
              changes: { name: 'Alpha Renamed' },
            });
            return fail(409, 'conflict', 'Changed elsewhere.');
          }
          if (parsed.changes.isArchived !== undefined) {
            expect(parsed.changes).toEqual({ isArchived: parsed.changes.isArchived });
            productState = {
              ...productState,
              isArchived: parsed.changes.isArchived,
              version: parsed.expectedVersion + 1,
            };
            return ok(productState);
          }
          expect(parsed).toEqual({
            expectedVersion: 2,
            changes: { name: 'Alpha Renamed' },
          });
          productState = { ...productState, name: 'Alpha Renamed', version: 3 };
          return ok(productState);
        },
        'GET /v1/products/prod-1': () => {
          productState = {
            ...productState,
            name: 'Alpha Latest',
            memberIds: [OWNER.id, MEMBER.id, 'u-hidden', 'u-hidden-2'],
            version: 2,
          };
          return ok(productState);
        },
      },
    },
  );

  const nameInput = (await screen.findByLabelText('Product name')) as HTMLInputElement;
  expect(nameInput.value).toBe('Alpha Product');
  expect(screen.getByText(/existing member is not visible in the directory/)).toBeTruthy();
  fireEvent.change(nameInput, { target: { value: 'Alpha Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save product' }));
  await screen.findByText(/This product changed\. The latest version is loaded/);
  expect(calls.some((call) => call.key === 'GET /v1/products/prod-1')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Save product' }));
  await screen.findByText('Product saved.');
  const patchesBeforeArchive = calls.filter((call) => call.key === 'PATCH /v1/products/prod-1');
  expect(patchesBeforeArchive.map((call) => call.body)).toEqual([
    { expectedVersion: 1, changes: { name: 'Alpha Renamed' } },
    { expectedVersion: 2, changes: { name: 'Alpha Renamed' } },
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'Archive product' }));
  await screen.findByRole('button', { name: 'Restore product' });
  fireEvent.click(screen.getByRole('button', { name: 'Restore product' }));
  await screen.findByRole('button', { name: 'Archive product' });
  const allPatches = calls.filter((call) => call.key === 'PATCH /v1/products/prod-1');
  expect(allPatches.slice(-2).map((call) => call.body)).toEqual([
    { expectedVersion: 3, changes: { isArchived: true } },
    { expectedVersion: 4, changes: { isArchived: false } },
  ]);
});

it('patches project settings and replaces product links with all/selected items while keeping unlisted links', async () => {
  const propProject = {
    ...PROJECT_1,
    memberIds: [OWNER.id, 'u-hidden'],
  };
  let projectState = { ...propProject };
  let putCount = 0;
  const { calls } = mountServerContexts(
    <ServerContexts view="settings" project={propProject} open={() => {}} />,
    {
      routes: {
        'GET /v1/projects/prj-1/product-links': () =>
          ok({
            data: [{ id: 'link-1', productId: 'prod-1', mode: 'selected', itemIds: ['it-1'] }],
            nextCursor: 'links-next',
          }),
        'GET /v1/projects/prj-1/product-links?cursor=links-next': () =>
          ok({
            data: [{ id: 'link-hidden', productId: 'prod-unlisted', mode: 'all', itemIds: [] }],
            nextCursor: null,
          }),
        'GET /v1/products': () => ok({ data: [PRODUCT_1, PRODUCT_2], nextCursor: null }),
        'GET /v1/work-items?projectId=prj-1': () =>
          ok({ data: WORK_ITEMS, nextCursor: null }),
        'PATCH /v1/projects/prj-1': (body) => {
          expect(body).toEqual({
            expectedVersion: 1,
            changes: {
              name: 'Orion Updated',
              leadId: MEMBER.id,
              ownerTeamId: null,
            },
          });
          projectState = {
            ...projectState,
            name: 'Orion Updated',
            leadId: MEMBER.id,
            ownerTeamId: null,
            version: 2,
          };
          return ok(projectState);
        },
        'GET /v1/projects/prj-1': () => {
          projectState = { ...projectState, version: 3 };
          return ok(projectState);
        },
        'PUT /v1/projects/prj-1/product-links': (body) => {
          const parsed = body as {
            expectedVersion: number;
            links: { productId: string; mode: string; itemIds: string[] }[];
          };
          putCount += 1;
          if (parsed.expectedVersion === 2) {
            expect(parsed.links).toEqual([
              { productId: 'prod-1', mode: 'selected', itemIds: ['it-1'] },
              { productId: 'prod-unlisted', mode: 'all', itemIds: [] },
              { productId: 'prod-2', mode: 'selected', itemIds: ['it-2'] },
            ]);
            return fail(409, 'conflict', 'Project changed.');
          }
          if (parsed.expectedVersion === 3) {
            expect(parsed.links).toEqual([
              { productId: 'prod-1', mode: 'selected', itemIds: ['it-1'] },
              { productId: 'prod-unlisted', mode: 'all', itemIds: [] },
              { productId: 'prod-2', mode: 'selected', itemIds: ['it-2'] },
            ]);
            projectState = { ...projectState, version: 4 };
            return ok(projectState);
          }
          expect(parsed.expectedVersion).toBe(4);
          expect(parsed.links).toEqual([
            { productId: 'prod-1', mode: 'selected', itemIds: ['it-1'] },
            { productId: 'prod-2', mode: 'selected', itemIds: ['it-2'] },
          ]);
          projectState = { ...projectState, version: 5 };
          return ok(projectState);
        },
      },
    },
  );

  const nameInput = (await screen.findByLabelText('Project name')) as HTMLInputElement;
  expect(nameInput.value).toBe('Apollo Launch');
  expect(screen.getByText(/existing member is not visible in the directory/)).toBeTruthy();
  await screen.findByText('Alpha Product');
  await screen.findByText('Linked product');
  await screen.findByText(/Selected items · 1/);

  fireEvent.change(nameInput, { target: { value: 'Orion Updated' } });
  fireEvent.change(screen.getByLabelText('Project lead'), { target: { value: MEMBER.id } });
  fireEvent.change(screen.getByLabelText('Owner team'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }));
  await screen.findByText('Project settings saved.');

  fireEvent.click(screen.getByRole('button', { name: 'Add product link' }));
  await screen.findByRole('option', { name: 'Beta Product' });
  fireEvent.change(screen.getByLabelText('Product'), { target: { value: 'prod-2' } });
  fireEvent.change(screen.getByLabelText('Contribution to product'), {
    target: { value: 'selected' },
  });
  fireEvent.click(await screen.findByRole('checkbox', { name: /ALP-2/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Save link' }));
  await screen.findByText(/This project changed\. The latest links are loaded/);
  expect(calls.some((call) => call.key === 'GET /v1/projects/prj-1')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Save link' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Save link' })),
  );
  await screen.findByText('Beta Product');

  fireEvent.click(screen.getByRole('button', { name: 'Remove link to Linked product' }));
  await waitFor(() => expect(putCount).toBe(3));
  await waitFor(() => expectAbsent(screen.queryByText('Linked product')));
});
