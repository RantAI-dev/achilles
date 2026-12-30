import { afterEach, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { installBrowserHistory, type BrowserHistory } from '../../../../../test/browserHistory';
import { ServerContexts } from '../index';
import { MEMBER, mountServerContexts, ok, OWNER, PRIYA } from './harness';

const PROJECT = { id: 'prj-1', key: 'ALP', name: 'Apollo Launch', description: '', color: '#0369a1',
  visibility: 'company', leadId: OWNER.id, memberIds: [OWNER.id, MEMBER.id], state: 'active', version: 1,
  ownerTeamId: null, targetOn: null, baselineTargetOn: null, budgetAccess: null } as const;
const ROSTER = '/tasks?project=prj-1&tab=teams';

let browser: BrowserHistory;
afterEach(() => {
  cleanup();
  browser.restore();
  window.history.replaceState(null, '', '/tasks');
});

it('leaves no history entry behind when a roster dialog closes', async () => {
  browser = installBrowserHistory('/tasks?view=all', ROSTER);
  mountServerContexts(
    <ServerContexts view="roster" project={{ ...PROJECT, memberIds: [...PROJECT.memberIds] }} open={() => {}} />,
    {
      routes: {
        'GET /v1/projects/prj-1/teams': () => ok({ data: [{
          id: 'link-alpha', teamId: 't-alpha', teamName: 'Alpha Squad', teamHandle: 'alpha', isLinked: true,
          responsibility: 'Launch coordination', contactId: MEMBER.id, hasMissingContact: false,
          participants: [{ userId: MEMBER.id, roleLabel: 'Launch lead' }], myRoleLabel: null, openCount: 0,
          version: 3, canManageParticipation: true, canManageMembers: true,
        }], nextCursor: null }),
        'GET /v1/projects/prj-1/contributors': () => ok({ data: [{
          id: 'contrib-priya', userId: PRIYA.id, displayName: PRIYA.name, roleLabel: 'Budget reviewer',
          version: 2, canManageParticipation: true,
        }], nextCursor: null }),
        'GET /v1/projects/prj-1/teams?source=workOnly': () => ok({ data: [], nextCursor: null }),
      },
    },
  );
  await screen.findByText('Launch coordination');
  await screen.findByText('Budget reviewer');

  for (const opener of [
    'Add team',
    'Edit Alpha Squad participation',
    'Add person',
    'Edit Priya Shah contributor',
  ]) {
    const button = screen.getAllByRole('button', { name: opener })[0]!;
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    await browser.settle();
    expect(browser.depth()).toBe(2);
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/ }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    await browser.settle();
    expect(browser.depth()).toBe(1);

    fireEvent.click(button);
    await screen.findByRole('dialog');
    await browser.settle();
    await browser.back();
    expect(screen.queryByRole('dialog') === null).toBe(true);
    expect(browser.address()).toBe(ROSTER);
    expect(browser.depth()).toBe(1);
  }

  await browser.back();
  expect(browser.address()).toBe('/tasks?view=all');
}, 25000);
