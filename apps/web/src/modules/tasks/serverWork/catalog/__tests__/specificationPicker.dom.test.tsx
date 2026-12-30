import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { envelope } from '../../../../../auth/__tests__/fakeServer';
import { useAchilles } from '../../../../../store/AchillesContext';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  AREA,
  CHILD_FEATURE,
  FEATURE_DETAIL,
  PRODUCT,
  ROOT_FEATURE,
  WITH_DOCS,
  documentRoutes,
  mountCatalog,
  ok,
  page,
  runtimeWith,
  type RouteHandler,
} from './harness';

const LINKED = {
  id: 'doc0',
  featureId: ROOT_FEATURE.id,
  sourceId: 'asset-0',
  revision: '',
  title: 'Delivery plan',
  createdBy: ROOT_FEATURE.ownerId,
  createdAt: '2026-12-01T08:00:00.000Z',
};

const FEATURE_ROUTES: Record<string, RouteHandler> = {
  'GET /v1/products/p1/areas': () => page([AREA]),
  'GET /v1/products/p1/features': () => page([ROOT_FEATURE, CHILD_FEATURE]),
  'GET /v1/features/f1': () => ok({ ...FEATURE_DETAIL, documents: [LINKED] }),
  'GET /v1/work-items?featureId=f1&featureId=f2': () => page([]),
};

let app: ReturnType<typeof useAchilles> | null = null;

function Probe() {
  app = useAchilles();
  return null;
}

async function openFeature() {
  fireEvent.click(await screen.findByRole('button', { name: 'Open Work' }));
  await screen.findByRole('button', { name: 'Add specification' });
}

function openSpecificationForm() {
  fireEvent.click(screen.getByRole('button', { name: 'Add specification' }));
  return screen.getByRole('form', { name: 'Add specification' });
}

afterEach(() => {
  cleanup();
  resetAllStores();
  app = null;
  window.history.replaceState(null, '', '/tasks');
});

describe('Feature specifications', () => {
  it('links a specification chosen by title and opens a linked one from its title', async () => {
    const { runtime, calls } = runtimeWith(
      {
        ...FEATURE_ROUTES,
        ...documentRoutes([
          { id: 'asset-0', title: 'Delivery plan' },
          { id: 'asset-1', title: 'RFC-1' },
        ]),
        ...documentRoutes([{ id: 'asset-2', title: 'Rollout notes' }], '&q=roll'),
        'POST /v1/features/f1/documents': () => ok({ ...LINKED, id: 'doc2', sourceId: 'asset-2' }, 201),
      },
      { capabilities: WITH_DOCS },
    );
    mountCatalog(PRODUCT, 'catalog', runtime, WITH_DOCS, <Probe />);
    await openFeature();

    expect(screen.queryByText('asset-0') === null).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delivery plan' }));
    expect(app!.activeModule).toBe('workspace');
    expect(app!.activeAssetId).toBe('asset-0');

    const form = openSpecificationForm();
    expect(within(form).queryByLabelText('Document source ID') === null).toBe(true);
    expect(await within(form).findByRole('radio', { name: 'RFC-1' })).toBeTruthy();
    // Already linked, so it is not offered again.
    expect(within(form).queryByRole('radio', { name: 'Delivery plan' }) === null).toBe(true);

    fireEvent.change(within(form).getByLabelText('Search documents'), { target: { value: 'roll' } });
    fireEvent.click(await within(form).findByRole('radio', { name: 'Rollout notes' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Link specification' }));
    await waitFor(() =>
      expect(calls.find((call) => call.key === 'POST /v1/features/f1/documents')?.body).toEqual({
        sourceId: 'asset-2',
      }),
    );
  });

  it('shows loading, failed and empty searches', async () => {
    let answer: (response: Response) => void = () => {};
    const first = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    let reads = 0;
    const routes = documentRoutes([]);
    const myDrive = Object.keys(routes).find((key) => key.includes('view=my_drive'))!;
    const { runtime } = runtimeWith(
      { ...FEATURE_ROUTES, ...routes, [myDrive]: () => (++reads === 1 ? first : page([])) },
      { capabilities: WITH_DOCS },
    );
    mountCatalog(PRODUCT, 'catalog', runtime, WITH_DOCS);
    await openFeature();
    const form = openSpecificationForm();

    expect(within(form).getByText('Searching documents…')).toBeTruthy();
    answer(envelope(403, 'forbidden'));
    expect(await within(form).findByText('Documents could not be searched.')).toBeTruthy();
    fireEvent.click(within(form).getByRole('button', { name: 'Retry search' }));
    expect(await within(form).findByText('No matching documents.')).toBeTruthy();
  });

  it('shows the stored reference and no title to a viewer without documents', async () => {
    const { runtime, calls } = runtimeWith(FEATURE_ROUTES);
    mountCatalog(PRODUCT, 'catalog', runtime);
    await openFeature();

    expect(screen.getByText('asset-0')).toBeTruthy();
    expect(screen.queryByText('Delivery plan') === null).toBe(true);
    const form = openSpecificationForm();
    expect(within(form).getByText('Documents are not available to you.')).toBeTruthy();
    expect(calls.some((call) => call.key.includes('/v1/workspace/'))).toBe(false);
  });
});

describe('Feature specification search', () => {
  it('searches a handful of spaces for each pause, and more only when asked', async () => {
    const spaces = Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, name: `Space ${index}` }));
    const listing = (view: string) => `GET /v1/workspace/assets?view=${view}&limit=10&kind=doc&sort=-updatedAt`;
    const spaceRoutes = Object.fromEntries(
      spaces.map((space) => [
        `GET /v1/workspace/assets?view=space&limit=10&spaceId=${space.id}&kind=doc&sort=-updatedAt`,
        () => page([]),
      ]),
    );
    const { runtime, calls } = runtimeWith(
      {
        ...FEATURE_ROUTES,
        ...documentRoutes([]),
        ...spaceRoutes,
        'GET /v1/workspace/spaces?limit=100': () => page(spaces),
        [listing('shared_with_me')]: () => page([]),
      },
      { capabilities: WITH_DOCS },
    );
    mountCatalog(PRODUCT, 'catalog', runtime, WITH_DOCS);
    await openFeature();
    const form = openSpecificationForm();
    const searched = () => calls.filter((call) => call.key.includes('view=space&')).length;

    expect(await within(form).findByText('Searched 4 of 6 spaces.')).toBeTruthy();
    expect(await within(form).findByText('No matching documents.')).toBeTruthy();
    expect(searched()).toBe(4);
    fireEvent.click(within(form).getByRole('button', { name: 'Search more spaces' }));
    await waitFor(() => expect(searched()).toBe(6));
    expect(within(form).queryByRole('button', { name: 'Search more spaces' }) === null).toBe(true);
  });
});
