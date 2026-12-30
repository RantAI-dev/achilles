import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { screen } from '@testing-library/react';
import { ServerContexts } from '../index';
import { mountServerContexts, ok } from './harness';

afterEach(() => {
  window.history.replaceState(null, '', '/tasks');
});

it('does not call a project unassigned when its lead cannot be named', async () => {
  const project = {
    id: 'prj-9', key: 'HID', name: 'Hidden Lead', description: '', color: '#2563eb', visibility: 'private',
    leadId: 'u-unseen', ownerTeamId: null, memberIds: [], state: 'active', targetOn: null, version: 1,
  };
  mountServerContexts(<ServerContexts view="portfolio" open={() => {}} />, {
    routes: {
      'GET /v1/products': () => ok({ data: [], nextCursor: null }),
      'GET /v1/projects': () => ok({ data: [project], nextCursor: null }),
    },
  });
  expect(await screen.findByText(/Lead Name not available/)).toBeTruthy();
  expectAbsent(screen.queryByText(/Lead Unassigned/));
});
