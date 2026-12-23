import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRuntimeActions } from '../../../../../api/RuntimeProvider';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { renderServerItems } from './harness';
import {
  DONE_ID,
  EPIC_ID,
  ORG_ID,
  OWNER_ID,
  PRODUCT_1,
  STANDALONE_ID,
  TASK_ID,
} from './mockServer';
import { createRelationsServer, FEATURE_1 } from './workRelationsFixture';

afterEach(() => {
  resetAllStores();
});

function relationSearches(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) =>
      req.method === 'GET' &&
      req.pathname === '/v1/work-items' &&
      req.search.get('sort') === 'title' &&
      req.search.get('limit') === '10',
  );
}

describe('relation editors states, drafts and scoped queries', () => {
  it('renders archived work as read-only in every new editor', async () => {
    const server = createRelationsServer();
    server.state.details.get(TASK_ID)!.isArchived = true;
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect((await within(aside).findAllByText('Archived work is read-only.')).length).toBeGreaterThanOrEqual(3);
    expectAbsent(within(aside).queryByLabelText('Search related work'));
    expectAbsent(within(aside).queryByLabelText('Search duplicate work'));
    expectAbsent(within(aside).queryByLabelText('Search features'));
    expectAbsent(within(aside).queryByLabelText('Feature product'));
    expectAbsent(within(aside).queryByRole('button', { name: 'Save duplicate' }));
  });

  it('hides link editing for guests while keeping read-only links visible', async () => {
    const server = createRelationsServer({ role: 'guest' });
    Object.assign(server.state.details.get(TASK_ID)!, {
      relatedIds: [EPIC_ID],
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findAllByText('Guests cannot change links on work.')).toHaveLength(3);
    expect(await within(aside).findByRole('button', { name: 'WRK-1 Launch campaign' })).toBeTruthy();
    expectAbsent(within(aside).queryByLabelText('Search related work'));
    expectAbsent(within(aside).queryByLabelText('Search duplicate work'));
    expectAbsent(within(aside).queryByRole('button', { name: 'Add blocker' }));
  });

  it('resets drafts and search text when the inspector switches items', async () => {
    const server = createRelationsServer();
    Object.assign(server.state.details.get(TASK_ID)!, {
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      relatedIds: [STANDALONE_ID],
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Choose WRK-3 Ship brief as duplicate' }),
    );
    fireEvent.change(within(aside).getByLabelText('Search features'), {
      target: { value: 'SSO' },
    });
    expect(within(aside).getByText('Selected duplicate: WRK-3 · Ship brief')).toBeTruthy();

    fireEvent.click(await within(aside).findByRole('button', { name: 'WRK-4 Personal follow-up' }));
    const nextAside = await screen.findByRole('complementary', { name: 'WRK-4 details' });
    await within(nextAside).findByLabelText('Title');
    expect((within(nextAside).getByLabelText('Search related work') as HTMLInputElement).value).toBe('');
    expect((within(nextAside).getByLabelText('Search duplicate work') as HTMLInputElement).value).toBe('');
    expect((within(nextAside).getByLabelText('Search features') as HTMLInputElement).value).toBe('');
    expect((within(nextAside).getByLabelText('Feature product') as HTMLSelectElement).value).toBe('');
    expectAbsent(within(nextAside).queryByText(/Selected duplicate:/));
  });

  it('resets drafts and search text when the acting scope changes', async () => {
    const server = createRelationsServer();
    Object.assign(server.state.details.get(TASK_ID)!, {
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
    });
    let bump: (() => void) | null = null;
    function ScopeProbe() {
      const actions = useRuntimeActions();
      bump = () => actions.setActingUser('another-actor');
      return null;
    }
    renderServerItems(server, {
      props: { itemId: TASK_ID },
      extra: <ScopeProbe />,
    });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Choose WRK-3 Ship brief as duplicate' }),
    );
    fireEvent.change(within(aside).getByLabelText('Search features'), {
      target: { value: 'SSO' },
    });
    expect(within(aside).getByText('Selected duplicate: WRK-3 · Ship brief')).toBeTruthy();

    act(() => bump!());
    await waitFor(() => {
      const input = screen.getByLabelText('Search related work') as HTMLInputElement;
      expect(input.value).toBe('');
    });
    const nextAside = screen.getByRole('complementary', { name: 'WRK-2 details' });
    expect((within(nextAside).getByLabelText('Search duplicate work') as HTMLInputElement).value).toBe('');
    expect((within(nextAside).getByLabelText('Search features') as HTMLInputElement).value).toBe('');
    expectAbsent(screen.queryByText(/Selected duplicate:/));
  });

  it('preserves every unrelated link set and restricted placeholders across product and blocker saves', async () => {
    const server = createRelationsServer();
    const user = userEvent.setup();
    const hiddenRelated = '0193b2c4-6666-7666-8666-666666666698';
    Object.assign(server.state.details.get(TASK_ID)!, {
      productIds: [],
      featureIds: [FEATURE_1],
      blockedByIds: [DONE_ID],
      relatedIds: [hiddenRelated],
      duplicateOfId: EPIC_ID,
      hasRestrictedBlockers: true,
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByText('Some prerequisites are restricted.')).toBeTruthy();
    expect(await within(aside).findByText('Restricted or unavailable item')).toBeTruthy();

    await user.click(within(aside).getByRole('checkbox', { name: 'Achilles' }));
    fireEvent.click(within(aside).getByRole('button', { name: 'Save product links' }));
    await waitFor(() =>
      expect(
        server.requests.filter(
          (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
        ),
      ).toHaveLength(1),
    );
    const puts = () =>
      server.requests.filter(
        (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
      );
    expect(puts()[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [DONE_ID],
      relatedIds: [hiddenRelated],
      duplicateOfId: EPIC_ID,
    });

    fireEvent.click(within(aside).getByRole('button', { name: 'Remove blocker WRK-3' }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1]!.body).toEqual({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [],
      relatedIds: [hiddenRelated],
      duplicateOfId: EPIC_ID,
    });
  });

  it('keeps candidate queries under the actor-scoped work root and invalidates them after writes', async () => {
    const server = createRelationsServer();
    server.state.details.get(TASK_ID)!.productIds = [PRODUCT_1];
    const view = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(relationSearches(server)).toHaveLength(0);
    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    await waitFor(() => expect(relationSearches(server).length).toBeGreaterThan(0));
    const keys = view.queryClient.getQueryCache().getAll().map((query) => query.queryKey);
    expect(
      keys.some(
        (key) =>
          key[0] === 'work' &&
          key[1] === 0 &&
          key[2] === ORG_ID &&
          key[3] === OWNER_ID &&
          key[4] === 'relations',
      ),
    ).toBe(true);

    const add = await within(aside).findByRole('button', {
      name: 'Add WRK-3 Ship brief as related',
    });
    const before = relationSearches(server).length;
    fireEvent.click(add);
    await waitFor(() =>
      expect(
        server.requests.some(
          (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(relationSearches(server).length).toBeGreaterThan(before));
  });
});
