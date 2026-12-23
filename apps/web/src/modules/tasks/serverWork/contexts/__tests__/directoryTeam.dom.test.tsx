import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ServerDestination } from '../../contract';
import { ServerContexts } from '../index';
import {
  fail,
  MEMBER,
  mountServerContexts,
  noContent,
  ok,
  OWNER,
} from './harness';

afterEach(() => {
  window.history.replaceState(null, '', '/tasks');
});

const STAGES = {
  todo: 'To do',
  inProgress: 'In progress',
  inReview: 'In review',
  done: 'Done',
};

function teamSummary(over: Record<string, unknown> = {}) {
  return {
    id: 't-alpha',
    handle: 'alpha',
    name: 'Alpha Squad',
    description: 'Launch coordination',
    leadId: MEMBER.id,
    memberCount: 2,
    contextCount: 1,
    openCount: 3,
    isMember: true,
    isPinned: false,
    settings: {
      teamId: 't-alpha',
      template: 'Custom',
      defaultView: 'Board',
      defaultTypeId: 'task',
      stages: STAGES,
      version: 1,
    },
    canManageMembers: true,
    canManageWorkflow: true,
    ...over,
  };
}

const PRODUCT_1 = {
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

it('searches live teams, paginates, pins through the server and creates a team atomically with retry key', async () => {
  const destinations: ServerDestination[] = [];
  let alphaPinned = false;
  let createAttempts = 0;
  const { calls } = mountServerContexts(
    <ServerContexts
      view="directory"
      open={(destination) => destinations.push(destination)}
    />,
    {
      routes: {
        'GET /v1/work-teams': () =>
          ok({
            data: [teamSummary({ isPinned: alphaPinned })],
            nextCursor: 'teams-next',
          }),
        'GET /v1/work-teams?cursor=teams-next': () =>
          ok({
            data: [
              teamSummary({
                id: 't-beta',
                handle: 'beta',
                name: 'Beta Team',
                leadId: OWNER.id,
                memberCount: 1,
                isPinned: true,
              }),
            ],
            nextCursor: null,
          }),
        'GET /v1/work-teams?q=beta': () =>
          ok({
            data: [
              teamSummary({
                id: 't-beta',
                handle: 'beta',
                name: 'Beta Team',
                leadId: OWNER.id,
                memberCount: 1,
                isPinned: true,
              }),
            ],
            nextCursor: null,
          }),
        'PUT /v1/me/work-team-pins/t-alpha': () => {
          alphaPinned = true;
          return noContent();
        },
        'GET /v1/products': () => ok({ data: [PRODUCT_1], nextCursor: null }),
        'GET /v1/projects': () => ok({ data: [PROJECT_1], nextCursor: null }),
        'POST /v1/work-teams': (body) => {
          createAttempts += 1;
          if (createAttempts === 1) return fail(503, 'unavailable', 'Try again.');
          expect(body).toMatchObject({
            team: {
              name: 'Social Media',
              handle: 'social-media',
              leadId: OWNER.id,
              autoSpace: false,
            },
            settings: { template: 'Custom', defaultView: 'Board' },
            context: {
              kind: 'product',
              id: 'prod-1',
              responsibility: 'Delivery',
              leadRoleLabel: 'Team lead',
            },
          });
          expect((body as { team: { memberIds: string[] } }).team.memberIds).toContain(OWNER.id);
          return ok(
            {
              teamId: 't-new',
              linkId: 'link-new',
              itemId: null,
              settings: {
                teamId: 't-new',
                template: 'Custom',
                defaultView: 'Board',
                defaultTypeId: 'task',
                stages: STAGES,
                version: 1,
              },
            },
            201,
          );
        },
      },
    },
  );

  await screen.findByText('Alpha Squad');
  await screen.findByText('Beta Team');

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search teams' }), {
    target: { value: 'beta' },
  });
  await waitFor(() => expectAbsent(screen.queryByText('Alpha Squad')));
  expect(calls.some((call) => call.key === 'GET /v1/work-teams?q=beta')).toBe(true);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search teams' }), {
    target: { value: '' },
  });
  await screen.findByText('Alpha Squad');

  fireEvent.click(screen.getByRole('button', { name: 'Pin Alpha Squad' }));
  await screen.findByRole('button', { name: 'Unpin Alpha Squad' });
  expect(calls.some((call) => call.key === 'PUT /v1/me/work-team-pins/t-alpha')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'New team' }));
  fireEvent.change(screen.getByLabelText('Team name'), { target: { value: 'Social Media' } });
  await screen.findByRole('option', { name: 'Product · Alpha Product' });
  fireEvent.change(screen.getByLabelText('Product or project'), { target: { value: 'product:prod-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create team' }));
  await screen.findByText('Try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Create team' }));
  await waitFor(() =>
    expect(destinations).toContainEqual({ kind: 'team', id: 't-new', tab: 'work' }),
  );
  const posts = calls.filter((call) => call.key === 'POST /v1/work-teams');
  expect(posts).toHaveLength(2);
  expect(posts[0]!.headers['idempotency-key']).toBeTruthy();
  expect(posts[1]!.headers['idempotency-key']).toBe(posts[0]!.headers['idempotency-key']);
  expect(posts[1]!.body).toMatchObject({ team: { autoSpace: false } });
});

it('shows team members from the directory, context links and manages workflow settings with conflict refresh', async () => {
  const destinations: ServerDestination[] = [];
  let settingsVersion = 1;
  let patchCount = 0;
  const summary = teamSummary({ isPinned: true });
  function Host() {
    const [tab, setTab] = useState('members');
    return (
      <ServerContexts
        view="team"
        teamId="t-alpha"
        tab={tab}
        open={(destination) => {
          destinations.push(destination);
          if (destination.kind === 'team' && destination.id === 't-alpha' && destination.tab) {
            setTab(destination.tab);
          }
        }}
      />
    );
  }
  const { calls } = mountServerContexts(<Host />, {
    routes: {
      'GET /v1/work-teams': () => ok({ data: [summary], nextCursor: null }),
      'GET /v1/work-teams/t-alpha/contexts': () =>
        ok({
          data: [
            {
              id: 'ctx-1',
              contextType: 'product',
              contextId: 'prod-1',
              name: 'Alpha Product',
              key: null,
              teamId: 't-alpha',
              responsibility: 'Release readiness',
              contactId: MEMBER.id,
              hasMissingContact: false,
              participantCount: 2,
              myRoleLabel: 'Engineering PIC',
              openCount: 3,
              isArchived: false,
              version: 1,
              canManageParticipation: true,
            },
            {
              id: 'ctx-2',
              contextType: 'project',
              contextId: 'prj-1',
              name: 'Apollo Launch',
              key: 'ALP',
              teamId: 't-alpha',
              responsibility: 'Implementation review',
              contactId: null,
              hasMissingContact: true,
              participantCount: 1,
              myRoleLabel: null,
              openCount: 0,
              isArchived: true,
              version: 2,
              canManageParticipation: false,
            },
          ],
          nextCursor: null,
        }),
      'PATCH /v1/work-teams/t-alpha/settings': (body) => {
        patchCount += 1;
        const parsed = body as {
          template: string;
          defaultView: string;
          stages: typeof STAGES;
          expectedVersion: number;
        };
        if (patchCount === 1) {
          expect(parsed.expectedVersion).toBe(1);
          expect(parsed.template).toBe('Engineering');
          expect(parsed.defaultView).toBe('List');
          return fail(409, 'conflict', 'Settings changed.');
        }
        expect(parsed.expectedVersion).toBe(2);
        expect(parsed.stages).toEqual(STAGES);
        settingsVersion = 3;
        return ok({
          teamId: 't-alpha',
          template: 'Engineering',
          defaultView: 'List',
          defaultTypeId: 'story',
          stages: { ...STAGES, inProgress: 'Development' },
          version: settingsVersion,
        });
      },
      'GET /v1/work-teams/t-alpha/settings': () =>
        ok({
          teamId: 't-alpha',
          template: 'Custom',
          defaultView: 'Board',
          defaultTypeId: 'task',
          stages: STAGES,
          version: 2,
        }),
    },
  });

  await screen.findByText('Ben Member');
  expect(screen.getByText(/Ada Owner/)).toBeTruthy();
  expect(screen.getAllByText('Team lead').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: 'Manage members' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Team settings' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'Engineering' } });
  fireEvent.change(screen.getByLabelText('Default view'), { target: { value: 'List' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await screen.findByText(/These settings changed\. The latest version is loaded/);
  expect(calls.some((call) => call.key === 'GET /v1/work-teams/t-alpha/settings')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await waitFor(() =>
    expectAbsent(screen.queryByRole('button', { name: 'Save settings' })),
  );
  const patches = calls.filter((call) => call.key === 'PATCH /v1/work-teams/t-alpha/settings');
  expect(patches).toHaveLength(2);
  expect(patches[0]!.body).toMatchObject({
    template: 'Engineering',
    defaultView: 'List',
    expectedVersion: 1,
  });
  expect(patches[1]!.body).toMatchObject({
    template: 'Engineering',
    defaultView: 'List',
    expectedVersion: 2,
  });

  fireEvent.click(screen.getByRole('tab', { name: /Contexts/ }));
  await screen.findByText('Release readiness');
  expect(screen.getByText('Ben Member')).toBeTruthy();
  expect(screen.getByText('Contact needed')).toBeTruthy();
  expect(screen.getByText('Your role · Engineering PIC')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Alpha Product Release readiness/ }));
  expect(destinations).toContainEqual({ kind: 'product', id: 'prod-1', tab: 'teams' });
  fireEvent.click(screen.getByRole('button', { name: 'Open work for Alpha Squad in Alpha Product' }));
  expect(destinations).toContainEqual({ kind: 'team', id: 't-alpha', tab: 'work' });
});

it('hides team settings when the server denies workflow management', async () => {
  mountServerContexts(
    <ServerContexts view="team" teamId="t-alpha" tab="members" open={() => {}} />,
    {
      routes: {
        'GET /v1/work-teams': () =>
          ok({
            data: [teamSummary({ canManageWorkflow: false, canManageMembers: false })],
            nextCursor: null,
          }),
      },
    },
  );
  await screen.findByText('Ben Member');
  expectAbsent(screen.queryByRole('button', { name: 'Manage members' }));
  expectAbsent(screen.queryByRole('button', { name: 'Team settings' }));
});
