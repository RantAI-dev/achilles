import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  ARCHIVED_PRODUCT,
  AREA,
  PRODUCT,
  mountCatalog,
  page,
  runtimeWith,
} from './harness';

afterEach(() => {
  cleanup();
  resetAllStores();
  window.history.replaceState(null, '', '/tasks');
});

describe('ServerCatalog safety', () => {
  it('renders archived products read-only across catalog and releases', async () => {
    const { runtime } = runtimeWith({
      'GET /v1/products/p-archived/areas': () => page([{ ...AREA, productId: ARCHIVED_PRODUCT.id }]),
      'GET /v1/products/p-archived/features': () => page([]),
      'GET /v1/products/p-archived/releases': () => page([]),
    });
    mountCatalog(ARCHIVED_PRODUCT, 'catalog', runtime);
    expect(await screen.findByText(/Archived\. This product is read-only/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'New area' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'New feature' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Edit area/ }) === null).toBe(true);

    cleanup();
    const second = runtimeWith({
      'GET /v1/products/p-archived/releases': () => page([]),
    });
    mountCatalog(ARCHIVED_PRODUCT, 'releases', second.runtime);
    expect(await screen.findByText(/Archived\. Drafts and immutable release history stay readable/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Plan release' }) as HTMLButtonElement).disabled).toBe(true);
  }, 20000);

  it('shows a safe denied state with no retry and no hidden server details', async () => {
    const denied = () =>
      Response.json(
        { error: { code: 'permission_denied', message: 'Hidden internal detail', requestId: 'r1' } },
        { status: 403, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r1' } },
      );
    const { runtime } = runtimeWith({
      'GET /v1/products/p1/areas': denied,
      'GET /v1/products/p1/features': () => page([]),
    });
    mountCatalog(PRODUCT, 'catalog', runtime);
    expect(await screen.findByText('This content is unavailable or you no longer have access.')).toBeTruthy();
    expect(screen.queryByText(/Hidden internal detail/) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Retry' }) === null).toBe(true);
  }, 20000);
});
