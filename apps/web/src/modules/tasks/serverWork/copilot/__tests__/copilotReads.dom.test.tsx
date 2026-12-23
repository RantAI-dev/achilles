import { expectAbsent } from '../../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  PRODUCT_ID,
  PROJECT_1,
  PROJECT_2,
  PROJECT_Q4,
  PROJECT_WEB,
  TASK_ID,
  TEAM_1,
  makeDetail,
  makeSummary,
  mountCopilot,
  ok,
  routesFor,
} from './harness';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';

async function openCopilot(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Work Copilot' }));
  return screen.findByLabelText('Ask Work Copilot');
}

async function ask(user: ReturnType<typeof userEvent.setup>, prompt: string) {
  const input = screen.getByLabelText('Ask Work Copilot') as HTMLInputElement;
  await user.clear(input);
  await user.type(input, prompt);
  await user.click(screen.getByRole('button', { name: 'Send command' }));
}

function writeCalls(calls: { key: string }[]) {
  return calls.filter((call) => !call.key.startsWith('GET '));
}

describe('API Work Copilot reads and navigation', () => {
  it('explains blockers and hides restricted dependency identifiers and names', async () => {
    const user = userEvent.setup();
    const blockedRoutes = routesFor({
      extra: {
        'GET /v1/work-items?isBlocked=true&archive=exclude&limit=50': () =>
          ok({
            data: [
              makeSummary({
                id: TASK_ID,
                key: 'WRK-4',
                title: 'Blocked launch',
                isBlocked: true,
              }),
            ],
            nextCursor: null,
          }),
        [`GET /v1/work-items/${TASK_ID}`]: () =>
          ok(
            makeDetail({
              id: TASK_ID,
              key: 'WRK-4',
              title: 'Blocked launch',
              isBlocked: true,
              blockedByIds: ['hidden-blocker-id'],
              hasRestrictedBlockers: true,
            }),
          ),
        'GET /v1/work-items/hidden-blocker-id': () => fail(404, 'not_found'),
      },
    });
    const mounted = mountCopilot(blockedRoutes);
    await openCopilot(user);
    await ask(user, 'Explain blockers');
    expect(await screen.findByText(/WRK-4 Blocked launch/)).toBeTruthy();
    expect(screen.getByText(/Restricted dependency/)).toBeTruthy();
    expectAbsent(screen.queryByText(/hidden-blocker-id/));
    expectAbsent(screen.queryByText(/Secret blocker/));
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('shows a real empty blocker result only after a successful response', async () => {
    const user = userEvent.setup();
    const empty = mountCopilot(
      routesFor({
        extra: {
          'GET /v1/work-items?isBlocked=true&archive=exclude&limit=50': () =>
            ok({ data: [], nextCursor: null }),
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Tampilkan blocker');
    expect(await screen.findByText(/No blocked work in the items you can read/)).toBeTruthy();
    expect(writeCalls(empty.calls)).toEqual([]);
    empty.view.unmount();

    const failed = mountCopilot(
      routesFor({
        extra: {
          'GET /v1/work-items?isBlocked=true&archive=exclude&limit=50': () =>
            new Response(
              JSON.stringify({
                error: { code: 'unavailable', message: 'busy', requestId: 'r-test' },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            ),
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Show blockers');
    expect(await screen.findByText(/Couldn't load blocked work. Try again./)).toBeTruthy();
    expectAbsent(screen.queryByText(/No blocked work/));
    expect(writeCalls(failed.calls)).toEqual([]);
  });

  it('opens a project, product, team, calendar, dashboard and requests', async () => {
    const user = userEvent.setup();
    const mounted = mountCopilot(routesFor({}), {
      capabilities: ['tasks', 'calendar', 'workspace', 'approvals'],
    });
    await openCopilot(user);

    await ask(user, 'Buka proyek Q4 Launch');
    expect(await screen.findByText('Opening project Q4 Launch.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?project=project-q4'));

    await ask(user, 'Open product Achilles');
    expect(await screen.findByText('Opening product Achilles.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?product=product-achilles'));

    await ask(user, 'Open team Engineering');
    expect(await screen.findByText('Opening team Engineering.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?team=team-eng&tab=work'));

    await ask(user, 'Buka kalender');
    expect(await screen.findByText('Opening Calendar.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('active-module').textContent).toBe('calendar'),
    );

    await ask(user, 'Open dashboard');
    expect(await screen.findByText('Opening Workspace dashboards.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('active-module').textContent).toBe('workspace'),
    );

    await ask(user, 'Open requests');
    expect(await screen.findByText('Opening Requests.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('active-module').textContent).toBe('approvals'),
    );
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('opens the context calendar and dashboard tabs when a project is active', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/tasks?project=project-q4');
    const mounted = mountCopilot(routesFor({}), {
      capabilities: ['tasks', 'calendar', 'workspace', 'approvals'],
    });
    await openCopilot(user);

    await ask(user, 'Buka kalender');
    expect(await screen.findByText('Opening the context calendar.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?project=project-q4&tab=calendar'));

    await ask(user, 'Open dashboard');
    expect(await screen.findByText('Opening the context dashboard.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?project=project-q4&tab=dashboard'));
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('refuses navigation to modules the account cannot access without changing module', async () => {
    const user = userEvent.setup();
    const mounted = mountCopilot(routesFor({}));
    await openCopilot(user);
    const before = screen.getByTestId('active-module').textContent;

    await ask(user, 'Buka kalender');
    expect(await screen.findByText("Calendar isn't available for your account.")).toBeTruthy();
    expect(screen.getByTestId('active-module').textContent).toBe(before);

    await ask(user, 'Open dashboard');
    expect(await screen.findByText("Dashboards aren't available for your account.")).toBeTruthy();
    expect(screen.getByTestId('active-module').textContent).toBe(before);

    await ask(user, 'Open requests');
    expect(await screen.findByText("Requests isn't available for your account.")).toBeTruthy();
    expect(screen.getByTestId('active-module').textContent).toBe(before);
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('disambiguates project, product and team names and answers unknown commands', async () => {
    const user = userEvent.setup();
    const products: WorkProduct[] = [
      {
        id: PRODUCT_ID,
        name: 'Achilles Core',
        visibility: 'company',
        ownerId: PROJECT_1.leadId,
        memberIds: [PROJECT_1.leadId],
        vision: '',
        audience: '',
        version: 1,
        isArchived: false,
      },
      {
        id: 'product-labs',
        name: 'Achilles Labs',
        visibility: 'company',
        ownerId: PROJECT_1.leadId,
        memberIds: [PROJECT_1.leadId],
        vision: '',
        audience: '',
        version: 1,
        isArchived: false,
      },
    ];
    const teams = [
      TEAM_1,
      { ...TEAM_1, id: 'team-eng-ops', name: 'Engineering Ops', handle: 'eng-ops' },
    ];
    const mounted = mountCopilot(
      routesFor({
        projects: [PROJECT_1, { ...PROJECT_2, name: 'Q4 Website' }],
        products,
        teams,
      }),
    );
    await openCopilot(user);

    const before = window.location.search;
    await ask(user, 'Open project Q4');
    expect(await screen.findByText(/Which project did you mean: Q4 Launch \(Q4L\), Q4 Website \(WEB\)/)).toBeTruthy();
    expect(window.location.search).toBe(before);

    await ask(user, 'Buka produk Achilles');
    expect(await screen.findByText(/Which product did you mean: Achilles Core, Achilles Labs/)).toBeTruthy();

    await ask(user, 'Open team Eng');
    expect(await screen.findByText(/Which team did you mean: Engineering, Engineering Ops/)).toBeTruthy();

    await ask(user, 'Buka proyek yang tidak ada');
    expect(await screen.findByText(/couldn't find an accessible project matching/)).toBeTruthy();

    await ask(user, 'Do the mystery thing');
    expect(await screen.findByText(/I can help with immediate Work commands/)).toBeTruthy();
    expect(window.location.search).toBe(before);
    expect(writeCalls(mounted.calls)).toEqual([]);
    expect(PROJECT_Q4).toBe(PROJECT_1.id);
    expect(PROJECT_WEB).toBe(PROJECT_2.id);
    expect(PRODUCT_ID).toBe(products[0]!.id);
  });
});
