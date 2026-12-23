import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ServerDestination } from '../../contract';
import { ServerContexts } from '../index';
import {
  fail,
  MEMBER,
  mountServerContexts,
  NEWBIE,
  noContent,
  ok,
  OWNER,
  PRIYA,
} from './harness';

afterEach(() => {
  window.history.replaceState(null, '', '/tasks');
});

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const PROJECT_1 = {
  id: 'prj-1',
  key: 'ALP',
  name: 'Apollo Launch',
  description: '',
  color: '#2563eb',
  visibility: 'company',
  leadId: OWNER.id,
  ownerTeamId: null,
  memberIds: [OWNER.id],
  state: 'active',
  version: 1,
  targetOn: null,
  baselineTargetOn: null,
  budgetAccess: null,
};

const TEAM_LINK_ROW = {
  id: 'link-alpha',
  teamId: 't-alpha',
  teamName: 'Alpha Squad',
  teamHandle: 'alpha',
  isLinked: true,
  responsibility: 'Launch coordination',
  contactId: MEMBER.id,
  hasMissingContact: false,
  participants: [
    { userId: MEMBER.id, roleLabel: 'Launch lead' },
    { userId: OWNER.id, roleLabel: 'Engineering PIC' },
  ],
  myRoleLabel: 'Engineering PIC',
  openCount: 4,
  version: 3,
  canManageParticipation: true,
  canManageMembers: true,
};

const BETA_TEAM_LINK = {
  ...TEAM_LINK_ROW,
  id: 'link-beta',
  teamId: 't-beta',
  teamName: 'Beta Team',
  teamHandle: 'beta',
  responsibility: 'Campaign delivery',
  contactId: OWNER.id,
  participants: [{ userId: OWNER.id, roleLabel: 'Team lead' }],
  myRoleLabel: null,
  openCount: 0,
  version: 1,
};

const CONTRIBUTOR_PRIYA = {
  id: 'contrib-priya',
  userId: PRIYA.id,
  displayName: PRIYA.name,
  roleLabel: 'Budget reviewer',
  version: 2,
  canManageParticipation: true,
};

const OTHER_BETA = {
  id: null,
  teamId: 't-beta',
  teamName: 'Beta Team',
  teamHandle: 'beta',
  isLinked: false,
  responsibility: '',
  contactId: null,
  hasMissingContact: false,
  participants: [],
  myRoleLabel: null,
  openCount: 2,
  version: null,
  canManageParticipation: true,
  canManageMembers: true,
};

it('manages linked teams, direct contributors, validation, confirmed removal and navigation', async () => {
  const destinations: ServerDestination[] = [];
  let linkedRows = [{ ...TEAM_LINK_ROW }];
  let contributorRows = [{ ...CONTRIBUTOR_PRIYA }];
  let otherRows = [{ ...OTHER_BETA }];
  let teamAttempts = 0;
  let contributorAttempts = 0;
  const { calls } = mountServerContexts(
    <ServerContexts
      view="roster"
      project={PROJECT_1}
      open={(destination) => destinations.push(destination)}
    />,
    {
      routes: {
        'GET /v1/projects/prj-1/teams': () =>
          ok({ data: linkedRows, nextCursor: null }),
        'GET /v1/projects/prj-1/contributors': () =>
          ok({ data: contributorRows, nextCursor: null }),
        'GET /v1/projects/prj-1/teams?source=workOnly': () =>
          ok({ data: otherRows, nextCursor: null }),
        'POST /v1/projects/prj-1/teams': (body) => {
          teamAttempts += 1;
          if (teamAttempts === 1) return fail(503, 'unavailable', 'Try again.');
          expect(body).toEqual({
            teamId: 't-beta',
            responsibility: 'Campaign delivery',
            contactId: OWNER.id,
            participants: [{ userId: OWNER.id, roleLabel: 'Team lead' }],
          });
          linkedRows = [...linkedRows, { ...BETA_TEAM_LINK }];
          otherRows = [];
          return ok(BETA_TEAM_LINK, 201);
        },
        'PATCH /v1/projects/prj-1/teams/t-alpha': (body) => {
          const parsed = body as {
            expectedVersion: number;
            responsibility: string;
            contactId: string;
            participants: { userId: string; roleLabel: string }[];
          };
          expect(parsed).toEqual({
            teamId: 't-alpha',
            expectedVersion: 3,
            responsibility: 'Launch delivery',
            contactId: OWNER.id,
            participants: [
              { userId: MEMBER.id, roleLabel: 'Launch lead' },
              { userId: OWNER.id, roleLabel: 'Reviewer' },
            ],
          });
          linkedRows = linkedRows.map((row) =>
            row.teamId === 't-alpha'
              ? {
                  ...row,
                  responsibility: 'Launch delivery',
                  contactId: OWNER.id,
                  participants: parsed.participants,
                  version: 4,
                }
              : row,
          );
          const updated = linkedRows.find((row) => row.teamId === 't-alpha')!;
          return ok({ ...updated, id: 'link-alpha' });
        },
        'DELETE /v1/projects/prj-1/teams/t-alpha?expectedVersion=4': () => {
          linkedRows = linkedRows.filter((row) => row.teamId !== 't-alpha');
          return noContent();
        },
        'POST /v1/projects/prj-1/contributors': (body) => {
          contributorAttempts += 1;
          if (contributorAttempts === 1) return fail(503, 'unavailable', 'Try again.');
          expect(body).toEqual({ userId: NEWBIE.id, roleLabel: 'QA reviewer' });
          const row = {
            id: 'contrib-new',
            userId: NEWBIE.id,
            displayName: NEWBIE.name,
            roleLabel: 'QA reviewer',
            version: 1,
            canManageParticipation: true,
          };
          contributorRows = [...contributorRows, row];
          return ok(row, 201);
        },
        'PATCH /v1/projects/prj-1/contributors/u-priya': (body) => {
          expect(body).toEqual({ roleLabel: 'Finance reviewer', expectedVersion: 2 });
          contributorRows = contributorRows.map((row) =>
            row.userId === PRIYA.id ? { ...row, roleLabel: 'Finance reviewer', version: 3 } : row,
          );
          return ok(contributorRows.find((row) => row.userId === PRIYA.id)!);
        },
        'DELETE /v1/projects/prj-1/contributors/u-priya?expectedVersion=3': () => {
          contributorRows = contributorRows.filter((row) => row.userId !== PRIYA.id);
          return noContent();
        },
      },
    },
  );

  await screen.findByText('Alpha Squad');
  await screen.findByText('Launch coordination');
  await screen.findByText('Budget reviewer');
  await screen.findByRole('button', { name: 'Beta Team' });

  await click(
    screen.getByRole('button', { name: 'View open work for Alpha Squad in Apollo Launch' }),
  );
  expect(destinations).toContainEqual({ kind: 'team', id: 't-alpha', tab: 'work', openOnly: true });
  await click(screen.getByRole('button', { name: /Alpha Squad Launch coordination/ }));
  expect(destinations.filter((d) => d.kind === 'team' && d.id === 't-alpha').length).toBe(2);

  await click(screen.getByRole('button', { name: 'View Alpha Squad roles' }));
  const rolesDialog = await screen.findByRole('dialog');
  expect(within(rolesDialog).getByText(/Launch lead/)).toBeTruthy();
  await click(within(rolesDialog).getByRole('button', { name: 'Done' }));

  await click(screen.getByRole('button', { name: 'Add team' }));
  let dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Existing team'), {
    target: { value: 't-beta' },
  });
  fireEvent.change(within(dialog).getByLabelText('Responsibility'), {
    target: { value: 'Campaign delivery' },
  });
  await click(within(dialog).getByRole('button', { name: 'Link team' }));
  await within(dialog).findByText('Try again.');
  await click(within(dialog).getByRole('button', { name: 'Link team' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Link team' })),
  );
  const teamPosts = calls.filter((call) => call.key === 'POST /v1/projects/prj-1/teams');
  expect(teamPosts).toHaveLength(2);
  expect(teamPosts[0]!.headers['idempotency-key']).toBeTruthy();
  expect(teamPosts[1]!.headers['idempotency-key']).toBe(
    teamPosts[0]!.headers['idempotency-key'],
  );
  await screen.findByText('Campaign delivery');

  await click(screen.getByRole('button', { name: 'Edit Alpha Squad participation' }));
  dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Point of contact'), {
    target: { value: OWNER.id },
  });
  fireEvent.change(within(dialog).getByLabelText('Role for Ada Owner'), {
    target: { value: '' },
  });
  await click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await within(dialog).findByText('Choose a point of contact and give them a role.');
  expect(
    calls.some((call) => call.key === 'PATCH /v1/projects/prj-1/teams/t-alpha'),
  ).toBe(false);

  fireEvent.change(within(dialog).getByLabelText('Role for Ada Owner'), {
    target: { value: 'Reviewer' },
  });
  fireEvent.change(within(dialog).getByLabelText('Responsibility'), {
    target: { value: 'Launch delivery' },
  });
  await click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Save changes' })),
  );
  expect(
    calls.some((call) => call.key === 'PATCH /v1/projects/prj-1/teams/t-alpha'),
  ).toBe(true);

  await waitFor(() =>
    expect(
      screen.queryByRole('button', { name: 'Edit Alpha Squad participation' }),
    ).toBeTruthy(),
  );
  await click(screen.getByRole('button', { name: 'Edit Alpha Squad participation' }));
  dialog = await screen.findByRole('dialog');
  await click(within(dialog).getByRole('button', { name: 'Remove team from context' }));
  dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText(/Remove Alpha Squad from Apollo Launch\?/)).toBeTruthy();
  await click(within(dialog).getByRole('button', { name: 'Remove team' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Remove team' })),
  );
  expect(
    calls.some(
      (call) => call.key === 'DELETE /v1/projects/prj-1/teams/t-alpha?expectedVersion=4',
    ),
  ).toBe(true);

  await click(screen.getByRole('button', { name: 'Add person' }));
  dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Person'), {
    target: { value: NEWBIE.id },
  });
  fireEvent.change(within(dialog).getByLabelText('Role in Apollo Launch'), {
    target: { value: 'QA reviewer' },
  });
  await click(within(dialog).getByRole('button', { name: 'Add person' }));
  await within(dialog).findByText('Try again.');
  await click(within(dialog).getByRole('button', { name: 'Add person' }));
  await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
  const contributorPosts = calls.filter(
    (call) => call.key === 'POST /v1/projects/prj-1/contributors',
  );
  expect(contributorPosts).toHaveLength(2);
  expect(contributorPosts[1]!.headers['idempotency-key']).toBe(
    contributorPosts[0]!.headers['idempotency-key'],
  );

  await click(screen.getByRole('button', { name: 'Edit Priya Shah contributor' }));
  dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Role in Apollo Launch'), {
    target: { value: 'Finance reviewer' },
  });
  await click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Save changes' })),
  );
  await screen.findByText('Finance reviewer');

  await click(screen.getByRole('button', { name: 'Edit Priya Shah contributor' }));
  dialog = await screen.findByRole('dialog');
  await click(within(dialog).getByRole('button', { name: 'Remove contributor' }));
  dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText(/Remove Priya Shah from Apollo Launch\?/)).toBeTruthy();
  await click(within(dialog).getByRole('button', { name: 'Remove contributor' }));
  await waitFor(() =>
    expect(
      calls.some(
        (call) =>
          call.key === 'DELETE /v1/projects/prj-1/contributors/u-priya?expectedVersion=3',
      ),
    ).toBe(true),
  );
});

it('creates a new team from the roster at the current project without a Space', async () => {
  const destinations: ServerDestination[] = [];
  const { calls } = mountServerContexts(
    <ServerContexts
      view="roster"
      project={PROJECT_1}
      open={(destination) => destinations.push(destination)}
    />,
    {
      routes: {
        'GET /v1/projects/prj-1/teams': () => ok({ data: [], nextCursor: null }),
        'GET /v1/projects/prj-1/contributors': () => ok({ data: [], nextCursor: null }),
        'GET /v1/projects/prj-1/teams?source=workOnly': () =>
          ok({ data: [], nextCursor: null }),
        'GET /v1/products': () => ok({ data: [], nextCursor: null }),
        'GET /v1/projects': () => ok({ data: [PROJECT_1], nextCursor: null }),
        'POST /v1/work-teams': (body) => {
          expect(body).toMatchObject({
            team: { name: 'Launch Pod', handle: 'launch-pod', autoSpace: false },
            context: {
              kind: 'project',
              id: 'prj-1',
              responsibility: 'Delivery',
              leadRoleLabel: 'Team lead',
            },
          });
          return ok(
            {
              teamId: 't-pod',
              linkId: 'link-pod',
              itemId: null,
              settings: {
                teamId: 't-pod',
                template: 'Custom',
                defaultView: 'Board',
                defaultTypeId: 'task',
                stages: {
                  todo: 'To do',
                  inProgress: 'In progress',
                  inReview: 'In review',
                  done: 'Done',
                },
                version: 1,
              },
            },
            201,
          );
        },
      },
    },
  );

  await screen.findByRole('button', { name: 'Add team' });
  await click(screen.getByRole('button', { name: 'Add team' }));
  let dialog = await screen.findByRole('dialog');
  await click(within(dialog).getByRole('button', { name: 'Create new team' }));
  dialog = await screen.findByRole('dialog');
  const contextSelect = within(dialog).getByLabelText('Product or project') as HTMLSelectElement;
  expect(contextSelect.value).toBe('project:prj-1');
  fireEvent.change(within(dialog).getByLabelText('Team name'), {
    target: { value: 'Launch Pod' },
  });
  await click(within(dialog).getByRole('button', { name: 'Create team' }));
  await waitFor(() =>
    expect(destinations).toContainEqual({ kind: 'team', id: 't-pod', tab: 'work' }),
  );
  expect(calls.some((call) => call.key === 'POST /v1/work-teams')).toBe(true);
});

it('hides mutating roster controls when server capabilities deny participation', async () => {
  mountServerContexts(
    <ServerContexts view="roster" project={PROJECT_1} open={() => {}} />,
    {
      routes: {
        'GET /v1/projects/prj-1/teams': () =>
          ok({
            data: [
              {
                ...TEAM_LINK_ROW,
                canManageParticipation: false,
                canManageMembers: false,
              },
            ],
            nextCursor: null,
          }),
        'GET /v1/projects/prj-1/contributors': () =>
          ok({
            data: [{ ...CONTRIBUTOR_PRIYA, canManageParticipation: false }],
            nextCursor: null,
          }),
        'GET /v1/projects/prj-1/teams?source=workOnly': () =>
          ok({
            data: [{ ...OTHER_BETA, canManageParticipation: false }],
            nextCursor: null,
          }),
      },
    },
  );
  await screen.findByText('Alpha Squad');
  expect(screen.getByText(/Read only/)).toBeTruthy();
  expectAbsent(screen.queryByRole('button', { name: 'Add team' }));
  expectAbsent(screen.queryByRole('button', { name: 'Add person' }));
  expect(
    screen.queryByRole('button', { name: 'Edit Alpha Squad participation' }),
  ).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Edit Priya Shah contributor' }),
  ).toBeNull();
  expect(
    screen.getByRole('button', { name: 'View open work for Alpha Squad in Apollo Launch' }),
  ).toBeTruthy();
});

it('shows an archived project roster as read only', async () => {
  mountServerContexts(
    <ServerContexts
      view="roster"
      project={{ ...PROJECT_1, state: 'archived' }}
      open={() => {}}
    />,
    {
      routes: {
        'GET /v1/projects/prj-1/teams': () => ok({ data: [], nextCursor: null }),
        'GET /v1/projects/prj-1/contributors': () => ok({ data: [], nextCursor: null }),
        'GET /v1/projects/prj-1/teams?source=workOnly': () =>
          ok({ data: [], nextCursor: null }),
      },
    },
  );
  await screen.findByText(/Archived project · The roster is read only/);
  expectAbsent(screen.queryByRole('button', { name: 'Add team' }));
  expectAbsent(screen.queryByRole('button', { name: 'Add person' }));
});

const PRODUCT_ROSTER = {
  id: 'prod-1',
  name: 'Alpha Product',
  vision: '',
  audience: '',
  visibility: 'company',
  ownerId: OWNER.id,
  memberIds: [OWNER.id],
  version: 1,
  isArchived: false,
};

it('uses product roster, link and contributor endpoints for a product context', async () => {
  const callsLog: { key: string; body: unknown }[] = [];
  let linkedRows: unknown[] = [];
  let contributorRows: unknown[] = [];
  const { calls } = mountServerContexts(
    <ServerContexts view="roster" product={PRODUCT_ROSTER} open={() => {}} />,
    {
      routes: {
        'GET /v1/products/prod-1/teams': () =>
          ok({ data: linkedRows, nextCursor: null }),
        'GET /v1/products/prod-1/contributors': () =>
          ok({ data: contributorRows, nextCursor: null }),
        'GET /v1/products/prod-1/teams?source=workOnly': () =>
          ok({ data: [], nextCursor: null }),
        'POST /v1/products/prod-1/teams': (body) => {
          callsLog.push({ key: 'link', body });
          expect(body).toEqual({
            teamId: 't-alpha',
            responsibility: 'Product launch',
            contactId: MEMBER.id,
            participants: [{ userId: MEMBER.id, roleLabel: 'Team lead' }],
          });
          const row = { ...TEAM_LINK_ROW, teamId: 't-alpha', responsibility: 'Product launch' };
          linkedRows = [row];
          return ok({ ...row, id: 'link-alpha' }, 201);
        },
        'POST /v1/products/prod-1/contributors': (body) => {
          callsLog.push({ key: 'contributor', body });
          expect(body).toEqual({ userId: NEWBIE.id, roleLabel: 'QA reviewer' });
          const row = {
            id: 'contrib-new',
            userId: NEWBIE.id,
            displayName: NEWBIE.name,
            roleLabel: 'QA reviewer',
            version: 1,
            canManageParticipation: true,
          };
          contributorRows = [row];
          return ok(row, 201);
        },
      },
    },
  );

  await screen.findByRole('button', { name: 'Add team' });
  await click(screen.getByRole('button', { name: 'Add team' }));
  let dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Existing team'), {
    target: { value: 't-alpha' },
  });
  fireEvent.change(within(dialog).getByLabelText('Responsibility'), {
    target: { value: 'Product launch' },
  });
  await click(within(dialog).getByRole('button', { name: 'Link team' }));
  await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
  await screen.findByText('Product launch');

  await click(screen.getByRole('button', { name: 'Add person' }));
  dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Person'), {
    target: { value: NEWBIE.id },
  });
  fireEvent.change(within(dialog).getByLabelText('Role in Alpha Product'), {
    target: { value: 'QA reviewer' },
  });
  await click(within(dialog).getByRole('button', { name: 'Add person' }));
  await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
  await screen.findByText('QA reviewer');
  expect(callsLog).toHaveLength(2);
  expect(calls.some((call) => call.key === 'POST /v1/products/prod-1/teams')).toBe(true);
  expect(calls.some((call) => call.key === 'POST /v1/products/prod-1/contributors')).toBe(true);
});
