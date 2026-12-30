import { afterEach, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { AREA, PRODUCT, conflict, mountCatalog, ok, page, runtimeWith } from './harness';

afterEach(() => resetAllStores());

it('takes the newer version after a refused area save and keeps what was typed', async () => {
  let area = AREA;
  const { runtime, calls } = runtimeWith({
    'GET /v1/products/p1/areas': () => page([area]),
    'GET /v1/products/p1/features': () => page([]),
    'PATCH /v1/product-areas/a1': (body) => {
      const input = body as { expectedVersion: number; name: string };
      if (input.expectedVersion !== area.version) return conflict();
      area = { ...area, name: input.name, version: area.version + 1 };
      return ok(area);
    },
  });
  mountCatalog(PRODUCT, 'catalog', runtime);

  fireEvent.click(await screen.findByRole('button', { name: `Edit area ${AREA.name}` }));
  const form = screen.getByRole('form', { name: 'Edit area' });
  const name = () => within(form).getByLabelText('Area name') as HTMLInputElement;
  fireEvent.change(name(), { target: { value: 'Delivery' } });
  area = { ...area, description: 'Changed by a colleague', version: 2 };

  const save = () => fireEvent.click(within(form).getByRole('button', { name: 'Save area' }));
  const patches = () => calls.filter((call) => call.key === 'PATCH /v1/product-areas/a1');
  save();
  await within(form).findByRole('alert');
  await waitFor(() => expect(within(form).getByRole('button', { name: 'Save area' }).hasAttribute('disabled')).toBe(false));
  expect(name().value).toBe('Delivery');
  save();
  await waitFor(() => expect(patches()).toHaveLength(2));
  expect(patches()[1]!.body).toMatchObject({ expectedVersion: 2, name: 'Delivery' });
});
