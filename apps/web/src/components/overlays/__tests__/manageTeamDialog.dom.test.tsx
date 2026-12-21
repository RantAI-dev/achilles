import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import workspaceFixture from '../../../demo/fixtures/workspace.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { expectAbsent } from '../../../test/expectAbsent';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { ManageTeamDialog } from '../ManageTeamDialog';

const AT = '2026-11-11T08:30:00.000Z';
const TEAM_ID = '0193b2c4-0000-7000-8000-000000000201';
const GRACE = {
  id: '0193b2c4-0000-7000-8000-0000000000a1',
  displayName: 'Grace Hopper',
  email: 'grace@example.test',
  role: 'member' as const,
  managerId: null,
  teamIds: [TEAM_ID],
};
const ALAN = {
  id: '0193b2c4-0000-7000-8000-0000000000a2',
  displayName: 'Alan Turing',
  email: 'alan@example.test',
  role: 'member' as const,
  managerId: null,
  teamIds: [] as string[],
};
const INVITED = {
  id: '0193b2c4-0000-7000-8000-0000000000a3',
  displayName: 'Invited Member',
  email: 'invited@example.test',
};
const GUEST = {
  id: '0193b2c4-0000-7000-8000-0000000000a9',
  displayName: 'Guest External',
  email: 'guest@example.test',
  role: 'guest' as const,
  managerId: null,
  teamIds: [] as string[],
};

function Harness({ teamId }: { teamId: string }) {
  const { teams, setTeamDefaultSpace } = useAchilles();
  const [open, setOpen] = useState(false);
  const team = teams.find((t) => t.id === teamId) ?? null;
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open team dialog
      </button>
      <button type="button" onClick={() => setTeamDefaultSpace(teamId, 'changed-elsewhere')}>
        Change the Space elsewhere
      </button>
      <span data-testid="default-space">{team?.defaultSpaceId ?? 'none'}</span>
      <ManageTeamDialog team={team} open={open} onOpenChange={setOpen} />
    </div>
  );
}

let switchToUser: ((userId: string) => void) | null = null;
function Switcher() {
  switchToUser = useAchilles().switchCurrentUser;
  return null;
}

function spaceFixture(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    description: '',
    visibility: 'team',
    defaultAccess: 'edit',
    teamId: null,
    icon: 'layers',
    access: { role: 'manager' },
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

/** The seeded team with a default Space, opened by its lead, behind one door. */
function mountSeededDialog(opts: {
  door: 'demo' | 'api';
  spaces: ReturnType<typeof spaceFixture>[] | (() => Response | Promise<Response>);
  extra?: Record<string, Route>;
  asLead?: boolean;
}) {
  const snap = seedWorkspaceDataSource.loadInitialSnapshot();
  const team = snap.teams.find((t) => t.defaultSpaceId)!;
  const lead = snap.users.find((u) => u.id === team.leadId)!;
  const features = ['admin', 'admin.teams', 'contacts', 'workspace', 'presence'];
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: snap.defaultUserId, displayName: snap.users[0].name, email: snap.users[0].email, role: 'owner', managerId: null, teamIds: [team.id] },
            { id: lead.id, displayName: lead.name, email: lead.email, role: 'member', managerId: null, teamIds: [team.id] },
            GRACE,
            ALAN,
          ],
          nextCursor: null,
        }),
      [`GET /v1/teams/${team.id}/members?limit=200`]: () =>
        Response.json({
          data: [
            { userId: lead.id, displayName: lead.name, email: lead.email, isLead: true, addedAt: AT },
            { userId: GRACE.id, displayName: GRACE.displayName, email: GRACE.email, isLead: false, addedAt: AT },
          ],
          nextCursor: null,
        }),
      'GET /v1/workspace/spaces?limit=100': () =>
        typeof opts.spaces === 'function' ? opts.spaces() : Response.json({ data: opts.spaces, nextCursor: null }),
      ...opts.extra,
    },
    { migrated: features }
  );
  runtime.setCapabilities(features);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={opts.door === 'demo' ? { mode: 'demo', hybrid: false } : API_ONLY}
          capabilities={features}
          migrated={features}
        >
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <Switcher />
              <Harness teamId={team.id} />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  act(() => switchToUser!(opts.asLead === false ? snap.defaultUserId : lead.id));
  return { calls, team };
}

function setup(opts: {
  role?: 'owner' | 'admin' | 'member';
  capabilities?: string[];
  leadId?: string;
  extra?: Record<string, Route>;
} = {}) {
  const role = opts.role ?? 'owner';
  const leadId = opts.leadId ?? ME.user.id;
  const team = {
    id: TEAM_ID,
    handle: 'platform',
    name: 'Platform',
    description: 'Core infra',
    leadId,
    autoSpace: false,
    defaultSpaceId: null,
    memberCount: 3,
    createdAt: AT,
    updatedAt: AT,
  };
  const me = { ...ME, organization: { ...ME.organization, role }, capabilities: opts.capabilities ?? ['admin', 'contacts'] };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role, managerId: null, teamIds: [TEAM_ID] },
            GRACE,
            ALAN,
            GUEST,
          ],
          nextCursor: null,
        }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [team], nextCursor: null }),
      [`GET /v1/teams/${TEAM_ID}/members?limit=200`]: () =>
        Response.json({
          data: [
            { userId: leadId, displayName: ME.user.displayName, email: ME.user.email, isLead: true, addedAt: AT },
            { userId: GRACE.id, displayName: GRACE.displayName, email: GRACE.email, isLead: false, addedAt: AT },
            { userId: INVITED.id, displayName: INVITED.displayName, email: INVITED.email, isLead: false, addedAt: AT },
          ],
          nextCursor: null,
        }),
      ...opts.extra,
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts', 'workspace', 'presence'] }
  );

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
        <TooltipProvider>
          <Harness teamId={TEAM_ID} />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  return { team, calls };
}

afterEach(async () => {
  await tick(10);
});

describe('ManageTeamDialog', () => {
  it('disables Save while members load, lists directory plus invited members, and diffs changes', async () => {
    let resolveMembers!: (res: Response) => void;
    const membersPromise = new Promise<Response>((r) => {
      resolveMembers = r;
    });
    const { team, calls } = setup({
      capabilities: ['admin', 'contacts'],
      extra: {
        [`GET /v1/teams/${TEAM_ID}/members?limit=200`]: () => membersPromise,
        [`PATCH /v1/teams/${TEAM_ID}`]: (body) => Response.json({ ...team, ...(body as object) }),
        [`POST /v1/teams/${TEAM_ID}/members`]: (body) =>
          Response.json({ userId: (body as { userId: string }).userId, displayName: ALAN.displayName, email: ALAN.email, isLead: false, addedAt: AT }, { status: 201 }),
        [`DELETE /v1/teams/${TEAM_ID}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
      },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    const saveBtn = within(dialog).getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expectAbsent(within(dialog).queryByLabelText('Linked Default Space'));

    resolveMembers(
      Response.json({
        data: [
          { userId: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, isLead: true, addedAt: AT },
          { userId: GRACE.id, displayName: GRACE.displayName, email: GRACE.email, isLead: false, addedAt: AT },
          { userId: INVITED.id, displayName: INVITED.displayName, email: INVITED.email, isLead: false, addedAt: AT },
        ],
        nextCursor: null,
      })
    );

    await screen.findByText('Invited Member');
    expectAbsent(within(dialog).queryByText('Guest External'));
    expect(saveBtn.disabled).toBe(false);

    const descInput = within(dialog).getByLabelText('Description');
    await userEvent.clear(descInput);
    await userEvent.type(descInput, 'Updated infra scope');
    await userEvent.click(within(dialog).getByRole('button', { name: /Alan Turing/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(saveBtn);

    const patchCall = calls.find((c) => c.key === `PATCH /v1/teams/${TEAM_ID}`);
    expect(patchCall?.body).toEqual({ description: 'Updated infra scope' });
    expect(calls.filter((c) => c.key === `POST /v1/teams/${TEAM_ID}/members`).map((c) => c.body)).toEqual([
      { userId: ALAN.id },
    ]);
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${TEAM_ID}/members/${GRACE.id}`)).toBe(true);
  });

  it('leaves a changed lead out of POST /members and removes the old lead if unchecked', async () => {
    const { team, calls } = setup({
      extra: {
        [`PATCH /v1/teams/${TEAM_ID}`]: (body) => Response.json({ ...team, ...(body as object) }),
        [`DELETE /v1/teams/${TEAM_ID}/members/${ME.user.id}`]: () => new Response(null, { status: 204 }),
      },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Invited Member');

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Team Lead' }));
    await userEvent.click(await screen.findByRole('option', { name: /Alan Turing/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(ME.user.displayName) }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(calls.find((c) => c.key === `PATCH /v1/teams/${TEAM_ID}`)?.body).toEqual({ leadId: ALAN.id });
    expect(calls.some((c) => c.key === `POST /v1/teams/${TEAM_ID}/members`)).toBe(false);
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${TEAM_ID}/members/${ME.user.id}`)).toBe(true);
  });

  it('locks name, handle, description and lead for non-admin team leads and skips PATCH', async () => {
    const { calls } = setup({
      role: 'member',
      capabilities: ['contacts'],
      leadId: ME.user.id,
      extra: {
        [`POST /v1/teams/${TEAM_ID}/members`]: (body) =>
          Response.json({ userId: (body as { userId: string }).userId, displayName: ALAN.displayName, email: ALAN.email, isLead: false, addedAt: AT }, { status: 201 }),
      },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Invited Member');

    expect((within(dialog).getByLabelText('Team Name') as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('Team Handle') as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('Description') as HTMLInputElement).disabled).toBe(true);
    const leadTrigger = within(dialog).getByRole('combobox', { name: 'Team Lead' });
    expect(leadTrigger.hasAttribute('data-disabled') || (leadTrigger as HTMLButtonElement).disabled).toBe(true);
    expectAbsent(within(dialog).queryByRole('button', { name: 'Delete Team' }));

    await userEvent.click(within(dialog).getByRole('button', { name: /Alan Turing/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(calls.some((c) => c.key === `PATCH /v1/teams/${TEAM_ID}`)).toBe(false);
    expect(calls.find((c) => c.key === `POST /v1/teams/${TEAM_ID}/members`)?.body).toEqual({ userId: ALAN.id });
  });

  it('gates presence and default space picker, calls setTeamDefaultSpace, and deletes via API', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const seededTeam = snap.teams[0];
    const features = ['admin', 'admin.teams', 'contacts', 'workspace', 'presence'];
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({
            data: [
              { id: snap.defaultUserId, displayName: snap.users[0].name, email: snap.users[0].email, role: 'owner', managerId: null, teamIds: [seededTeam.id] },
              GRACE,
            ],
            nextCursor: null,
          }),
        [`GET /v1/teams/${seededTeam.id}/members?limit=200`]: () =>
          Response.json({
            data: [
              { userId: snap.defaultUserId, displayName: snap.users[0].name, email: snap.users[0].email, isLead: true, addedAt: AT },
            ],
            nextCursor: null,
          }),
        'GET /v1/workspace/spaces?limit=100': () =>
          Response.json({
            data: workspaceFixture.spaces.map((s) => ({
              id: s.id,
              name: s.name,
              description: s.description,
              visibility: s.visibility,
              defaultAccess: s.defaultAccess,
              teamId: s.teamId ?? null,
              icon: s.icon,
              access: { role: 'manager' },
              createdAt: AT,
              updatedAt: AT,
            })),
            nextCursor: null,
          }),
        [`PATCH /v1/teams/${seededTeam.id}`]: (body) => Response.json({ ...seededTeam, ...(body as object) }),
        [`DELETE /v1/teams/${seededTeam.id}`]: () => new Response(null, { status: 204 }),
      },
      { migrated: features }
    );
    runtime.setCapabilities(features);

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <Harness teamId={seededTeam.id} />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    expect(within(dialog).getAllByTitle('Available').length).toBeGreaterThan(0);

    const spaceSelect = within(dialog).getByRole('combobox', { name: 'Linked Default Space' });
    await userEvent.click(spaceSelect);
    const spaceOptions = await screen.findAllByRole('option');
    const noneOption = spaceOptions.find((o) => o.textContent?.includes('None'));
    const otherOption = spaceOptions.find((o) => !o.textContent?.includes('None'));
    const targetOption = seededTeam.defaultSpaceId ? noneOption : otherOption;
    expect(targetOption).toBeTruthy();
    await userEvent.click(targetOption!);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    if (seededTeam.defaultSpaceId) {
      expect(screen.getByTestId('default-space').textContent).toBe('none');
    } else {
      expect(screen.getByTestId('default-space').textContent).not.toBe('none');
    }

    await userEvent.click(screen.getByRole('button', { name: 'Open team dialog' }));
    const dialog2 = await screen.findByRole('dialog', { name: 'Manage Team' });
    await userEvent.click(within(dialog2).getByRole('button', { name: 'Delete Team' }));
    expect(
      within(dialog2).getByText(
        "Projects and Spaces remain intact. This team's Spaces become private Spaces: their files stay, and the team lead and existing direct Space managers keep access — you may lose access to them at once. Other team members who only had access through this team lose access. Company Spaces are unchanged. The team's calendar events are deleted and their meetings end. A call in progress continues until it closes."
      )
    ).toBeTruthy();
    await userEvent.click(within(dialog2).getByRole('button', { name: 'Confirm Delete' }));
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${seededTeam.id}`)).toBe(true);
  });

  it('shows server error in role="alert" inside the dialog when update fails', async () => {
    setup({
      extra: {
        [`PATCH /v1/teams/${TEAM_ID}`]: () =>
          envelope(409, 'conflict', { message: 'This handle is already taken in this organization.' }),
      },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Invited Member');
    const nameInput = within(dialog).getByLabelText('Team Name');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Duplicate');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'This handle is already taken in this organization.'
    );
  });

  it('names a default Space outside the visible list and still offers None for it', async () => {
    mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: [spaceFixture('65b745b4-94e0-54c3-973e-c8f7d9271ecb', 'Finance & Ops')],
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    const spaceSelect = within(dialog).getByRole('combobox', { name: 'Linked Default Space' });
    await waitFor(() => expect(spaceSelect.textContent).toContain('A Space you cannot see'));
    expect(spaceSelect.hasAttribute('data-disabled') || (spaceSelect as HTMLButtonElement).disabled).toBe(false);

    await userEvent.click(spaceSelect);
    const options = await screen.findAllByRole('option');
    expect(options.some((o) => o.textContent?.trim() === 'A Space you cannot see')).toBe(true);
    expect(options.some((o) => o.textContent?.includes('None'))).toBe(true);
  });

  it('says that the Spaces load, or could not be loaded, instead of naming the Space unseen', async () => {
    let answer: (response: Response) => void = () => {};
    mountSeededDialog({ door: 'demo', spaces: () => new Promise<Response>((resolve) => (answer = resolve)) });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    const picker = within(dialog).getByRole('combobox', { name: 'Linked Default Space' }) as HTMLButtonElement;
    expect(picker.textContent).toContain('Loading Spaces…');
    expect(picker.hasAttribute('data-disabled') || picker.disabled).toBe(true);
    act(() => answer(envelope(500, 'internal')));
    await waitFor(() => expect(picker.textContent).toContain('Spaces could not be loaded'));
    expect(picker.hasAttribute('data-disabled') || picker.disabled).toBe(true);
  });

  it('locks the Space picker for a non-admin lead on the API door, shows the current Space, and saves members only', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls } = mountSeededDialog({
      door: 'api',
      spaces: [spaceFixture(team.defaultSpaceId!, 'Product & Engineering', { teamId: team.id })],
      extra: {
        [`POST /v1/teams/${team.id}/members`]: (body) =>
          Response.json(
            { userId: (body as { userId: string }).userId, displayName: ALAN.displayName, email: ALAN.email, isLead: false, addedAt: AT },
            { status: 201 }
          ),
      },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    const spaceSelect = within(dialog).getByRole('combobox', { name: 'Linked Default Space' });
    expect(spaceSelect.hasAttribute('data-disabled') || (spaceSelect as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(spaceSelect.textContent).toContain('Product & Engineering'));
    const reason = within(dialog).getByText(
      'Only organization owners and admins can change the default Space.'
    );
    expect(spaceSelect.getAttribute('aria-describedby')).toBe(reason.id);
    expect(within(dialog).getByText(`Team Lead self-service · Manage members for @${team.handle}.`)).toBeTruthy();
    expect(within(dialog).getByText('Team Lead self-service · Members editable')).toBeTruthy();
    expect(within(dialog).queryAllByText(/Members & Space editable/)).toHaveLength(0);

    // The team's Space changes while the dialog is open: saving must not put the old one back.
    fireEvent.click(screen.getByText('Change the Space elsewhere'));
    await userEvent.click(within(dialog).getByRole('button', { name: /Alan Turing/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    expect(calls.find((c) => c.key === `POST /v1/teams/${team.id}/members`)?.body).toEqual({ userId: ALAN.id });
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(screen.getByTestId('default-space').textContent).toBe('changed-elsewhere');
  });

  /** The dialog open for an admin, over a server that takes team writes, and how often the Spaces were read. */
  async function openForWrites(addMember?: () => Response) {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls } = mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: [spaceFixture(team.defaultSpaceId!, 'Product & Engineering', { teamId: team.id })],
      extra: {
        [`PATCH /v1/teams/${team.id}`]: (body) => Response.json({ ...team, ...(body as object) }),
        [`POST /v1/teams/${team.id}/members`]: () =>
          addMember?.() ??
          Response.json(
            { userId: ALAN.id, displayName: ALAN.displayName, email: ALAN.email, isLead: false, addedAt: AT },
            { status: 201 }
          ),
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
        [`DELETE /v1/teams/${team.id}`]: () => new Response(null, { status: 204 }),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    const picker = within(dialog).getByRole('combobox', { name: 'Linked Default Space' });
    await waitFor(() => expect(picker.textContent).toContain('Product & Engineering'));
    const spacesReads = () => calls.filter((c) => c.key === 'GET /v1/workspace/spaces?limit=100').length;
    return { calls, team, dialog, spacesReads, before: spacesReads() };
  }

  it('reads the Spaces again after a member is added, and not after a new name', async () => {
    const { calls, team, dialog, spacesReads, before } = await openForWrites();
    fireEvent.change(within(dialog).getByLabelText('Team Name'), { target: { value: 'Renamed' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(calls.some((c) => c.key === `PATCH /v1/teams/${team.id}`)).toBe(true);
    expect(spacesReads()).toBe(before);
    await userEvent.click(screen.getByRole('button', { name: 'Open team dialog' }));
    const again = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(again).findByText('Grace Hopper');
    // Opening the dialog may read them by itself, so count from here.
    const reopened = spacesReads();
    await userEvent.click(within(again).getByRole('button', { name: /Alan Turing/ }));
    await userEvent.click(within(again).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(spacesReads()).toBeGreaterThan(reopened));
  });

  it('reads the Spaces again after a member is removed', async () => {
    const { calls, team, dialog, spacesReads, before } = await openForWrites();
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(spacesReads()).toBeGreaterThan(before));
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${team.id}/members/${GRACE.id}`)).toBe(true);
  });

  it('leaves the Space alone when nobody picked one, also if it changed while the dialog was open', async () => {
    const { dialog } = await openForWrites();
    fireEvent.change(within(dialog).getByLabelText('Team Name'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByText('Change the Space elsewhere'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(screen.getByTestId('default-space').textContent).toBe('changed-elsewhere');
  });

  it('reads the Spaces again when the new lead is saved but a member is refused', async () => {
    const { dialog, spacesReads, before } = await openForWrites(() => envelope(500, 'internal', { message: 'boom' }));
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Team Lead' }));
    await userEvent.click(await screen.findByRole('option', { name: /Alex Morgan/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Alan Turing/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await within(dialog).findByRole('alert');
    await waitFor(() => expect(spacesReads()).toBeGreaterThan(before));
  });

  it('reads the Spaces again after the default Space is changed', async () => {
    const { calls, team, dialog, spacesReads, before } = await openForWrites();
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Linked Default Space' }));
    await userEvent.click(await screen.findByRole('option', { name: /None/ }));
    // Clearing also turns the automatic Space off, and the field says so.
    expect(
      within(dialog).getByText('Choosing None also turns the automatic Space off.')
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(calls.find((c) => c.key === `PATCH /v1/teams/${team.id}`)?.body).toEqual({
      defaultSpaceId: null,
      autoSpace: false,
    });
    await waitFor(() => expect(spacesReads()).toBeGreaterThan(before));
  });

  const HANDBOOK = '65b745b4-94e0-54c3-973e-c8f7d9271ecb';
  const SECRETS = '0193b2c4-0000-7000-8000-0000000000c1';
  const THEIRS = '0193b2c4-0000-7000-8000-0000000000c2';

  /** An org admin on the API door, with company, private and other-team Spaces on offer. */
  async function openAdminOnApiDoor(patch: Route) {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls } = mountSeededDialog({
      door: 'api',
      asLead: false,
      spaces: [
        spaceFixture(team.defaultSpaceId!, 'Product & Engineering', { teamId: team.id }),
        spaceFixture(HANDBOOK, 'Handbook', { visibility: 'company' }),
        spaceFixture(SECRETS, 'Secrets', { visibility: 'private' }),
        spaceFixture(THEIRS, 'Theirs', { visibility: 'team', teamId: 'some-other-team' }),
      ],
      extra: { [`PATCH /v1/teams/${team.id}`]: patch },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    const picker = within(dialog).getByRole('combobox', { name: 'Linked Default Space' });
    await waitFor(() => expect(picker.textContent).toContain('Product & Engineering'));
    return { calls, team, dialog, picker };
  }

  it('lists only allowed Spaces for an org admin and sends defaultSpaceId in the PATCH', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls, dialog, picker } = await openAdminOnApiDoor((body) =>
      Response.json({ ...team, ...(body as object) })
    );
    expect(picker.hasAttribute('data-disabled') || (picker as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(picker);
    const labels = (await screen.findAllByRole('option')).map((o) => o.textContent ?? '');
    expect(labels.some((l) => l.includes('Handbook'))).toBe(true);
    expect(labels.some((l) => l.includes('Secrets'))).toBe(false);
    expect(labels.some((l) => l.includes('Theirs'))).toBe(false);
    await userEvent.click(await screen.findByRole('option', { name: /Handbook/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(calls.find((c) => c.key === `PATCH /v1/teams/${team.id}`)?.body).toEqual({
      defaultSpaceId: HANDBOOK,
    });
  });

  it('changes the default Space by keyboard', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls, dialog, picker } = await openAdminOnApiDoor((body) =>
      Response.json({ ...team, ...(body as object) })
    );
    (picker as HTMLElement).focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(calls.find((c) => c.key === `PATCH /v1/teams/${team.id}`)?.body).toEqual({
      defaultSpaceId: HANDBOOK,
    });
  });

  it('shows the server refusal for a Space in plain words', async () => {
    const { dialog, picker } = await openAdminOnApiDoor(() =>
      envelope(400, 'invalid_request', {
        errors: [
          {
            field: '/defaultSpaceId',
            code: 'invalid',
            message: 'Choose a company Space or a Space that belongs to this team.',
          },
        ],
      })
    );
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole('option', { name: /Handbook/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Choose a company Space or a Space that belongs to this team.'
    );
  });

  it('reads the Spaces again after the team is deleted', async () => {
    const { calls, team, dialog, spacesReads, before } = await openForWrites();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete Team' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => expect(spacesReads()).toBeGreaterThan(before));
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${team.id}`)).toBe(true);
  });

  it('lists grants for already-removed people when a later removal fails, holding Save during the check', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const spaceId = team.defaultSpaceId!;
    let resolveList!: (response: Response) => void;
    const listGate = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    const { calls } = mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: () =>
        Response.json({
          data: [
            {
              ...spaceFixture(spaceId, 'Product & Engineering'),
              teamId: team.id,
              access: { role: 'manager', canManage: true, canCreateAssets: true },
            },
          ],
          nextCursor: null,
        }),
      extra: {
        [`GET /v1/teams/${team.id}/members?limit=200`]: () =>
          Response.json({
            data: [
              { userId: team.leadId, displayName: 'Lead', email: 'lead@test', isLead: true, addedAt: AT },
              { userId: GRACE.id, displayName: GRACE.displayName, email: GRACE.email, isLead: false, addedAt: AT },
              { userId: INVITED.id, displayName: INVITED.displayName, email: INVITED.email, isLead: false, addedAt: AT },
            ],
            nextCursor: null,
          }),
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
        [`DELETE /v1/teams/${team.id}/members/${INVITED.id}`]: () => envelope(500, 'internal', { message: 'boom' }),
        [`GET /v1/workspace/spaces/${spaceId}/members/${GRACE.id}/remaining-direct-grants?limit=100`]: () => listGate,
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Invited Member/ }));
    const saveBtn = within(dialog).getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await userEvent.click(saveBtn);

    // The grants list is still unanswered: Save stays disabled meanwhile.
    await waitFor(() => expect(saveBtn.disabled).toBe(true));
    resolveList(
      Response.json({
        data: [
          {
            grantId: '0193b2c4-0000-7000-8000-000000000701',
            assetId: '0193b2c4-0000-7000-8000-000000000702',
            assetTitle: 'Budget plan',
            role: 'viewer',
            grantedBy: null,
            createdAt: AT,
          },
        ],
        nextCursor: null,
      }),
    );
    const grantsDialog = await screen.findByRole('dialog', { name: 'Direct grants still held' });
    expect(within(grantsDialog).getByText('Budget plan')).toBeTruthy();
    await userEvent.click(within(grantsDialog).getByRole('button', { name: 'Keep' }));

    // Grace was already removed, so she got the list; the failed removal's error is
    // waiting in the team dialog, which stays open for the retry.
    const teamDialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    const alert = await within(teamDialog).findByRole('alert');
    expect(alert.textContent).toContain('boom');
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${team.id}/members/${GRACE.id}`)).toBe(true);
    expect(calls.some((c) => c.key === `DELETE /v1/teams/${team.id}/members/${INVITED.id}`)).toBe(true);
  });

  it('says the remaining grants could not be checked when the Spaces cannot load', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: () => envelope(500, 'internal', { message: 'boom' }),
      extra: {
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('could not be checked');
    expectAbsent(screen.queryByText('Direct grants still held'));
  });

  it('keeps a failed removal on screen when the caller manages none of the team Spaces', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const { calls } = mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: () => Response.json({ data: [], nextCursor: null }),
      extra: {
        [`GET /v1/teams/${team.id}/members?limit=200`]: () =>
          Response.json({
            data: [
              { userId: team.leadId, displayName: 'Lead', email: 'lead@test', isLead: true, addedAt: AT },
              { userId: GRACE.id, displayName: GRACE.displayName, email: GRACE.email, isLead: false, addedAt: AT },
              { userId: INVITED.id, displayName: INVITED.displayName, email: INVITED.email, isLead: false, addedAt: AT },
            ],
            nextCursor: null,
          }),
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
        [`DELETE /v1/teams/${team.id}/members/${INVITED.id}`]: () => envelope(500, 'internal', { message: 'boom' }),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Invited Member/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    await waitFor(() =>
      expect(calls.some((c) => c.key === `DELETE /v1/teams/${team.id}/members/${INVITED.id}`)).toBe(true),
    );
    const open = await screen.findByRole('dialog', { name: 'Manage Team' });
    expect((await within(open).findByRole('alert')).textContent).toContain('boom');
  });

  it('checks the grants against the Spaces as they are after the save, not as they were at Save', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const spaceId = team.defaultSpaceId!;
    // No managed team Space when the dialog opens; one appears while the save runs
    // (the removal answers after it, so only a fresh Spaces read can see it).
    let spaceAdded = false;
    const { calls } = mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: () =>
        Response.json({
          data: spaceAdded
            ? [
                {
                  ...spaceFixture(spaceId, 'Product & Engineering'),
                  teamId: team.id,
                  access: { role: 'manager', canManage: true, canCreateAssets: true },
                },
              ]
            : [],
          nextCursor: null,
        }),
      extra: {
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => {
          spaceAdded = true;
          return new Response(null, { status: 204 });
        },
        [`GET /v1/workspace/spaces/${spaceId}/members/${GRACE.id}/remaining-direct-grants?limit=100`]: () =>
          Response.json({
            data: [
              {
                grantId: '0193b2c4-0000-7000-8000-000000000701',
                assetId: '0193b2c4-0000-7000-8000-000000000702',
                assetTitle: 'Budget plan',
                role: 'viewer',
                grantedBy: null,
                createdAt: AT,
              },
            ],
            nextCursor: null,
          }),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(await screen.findByText('Budget plan')).toBeTruthy();
    expect(screen.getByText('Direct grants still held')).toBeTruthy();
    expect(
      calls.some(
        (c) => c.key === `GET /v1/workspace/spaces/${spaceId}/members/${GRACE.id}/remaining-direct-grants?limit=100`,
      ),
    ).toBe(true);
  });

  it('holds Save through the Spaces read after a removal, and warns when that read fails', async () => {
    let removed = false;
    let readsAfterRemoval = 0;
    let failRead: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      failRead = resolve;
    });
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: async () => {
        // The first read after the removal is the mutation's own, under its pending state.
        if (!removed || ++readsAfterRemoval === 1) return Response.json({ data: [], nextCursor: null });
        await gate;
        return envelope(500, 'internal_error');
      },
      extra: {
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => {
          removed = true;
          return new Response(null, { status: 204 });
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    const save = within(dialog).getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;
    await userEvent.click(save);
    await waitFor(() => expect(readsAfterRemoval).toBe(2));
    await waitFor(() => expect(save.disabled).toBe(true));

    failRead();
    expect(await within(dialog).findByText(/could not be checked because the Spaces could not be loaded/)).toBeTruthy();
    expect(save.disabled).toBe(false);
  });

  it('keeps a saved default Space in the demo context when a member removal then fails', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: [spaceFixture(team.defaultSpaceId!, 'Product & Engineering', { teamId: team.id })],
      extra: {
        [`PATCH /v1/teams/${team.id}`]: () => Response.json({ ...team, defaultSpaceId: null }),
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () =>
          envelope(500, 'internal_error'),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('combobox', { name: /Space/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'None (No default Space)' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('default-space').textContent).toBe('none');
  });

  it('closing Manage Team while the grants load cancels it: the grants dialog never opens', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const team = snap.teams.find((t) => t.defaultSpaceId)!;
    const spaceId = team.defaultSpaceId!;
    let resolveList!: (response: Response) => void;
    const listGate = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    const { calls } = mountSeededDialog({
      door: 'demo',
      asLead: false,
      spaces: () =>
        Response.json({
          data: [
            {
              ...spaceFixture(spaceId, 'Product & Engineering'),
              teamId: team.id,
              access: { role: 'manager', canManage: true, canCreateAssets: true },
            },
          ],
          nextCursor: null,
        }),
      extra: {
        [`DELETE /v1/teams/${team.id}/members/${GRACE.id}`]: () => new Response(null, { status: 204 }),
        [`GET /v1/workspace/spaces/${spaceId}/members/${GRACE.id}/remaining-direct-grants?limit=100`]: () =>
          listGate,
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open team dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Manage Team' });
    await within(dialog).findByText('Grace Hopper');
    await userEvent.click(within(dialog).getByRole('button', { name: /Grace Hopper/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    // The grants list is in flight (Save held) when the team dialog is closed.
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.key ===
            `GET /v1/workspace/spaces/${spaceId}/members/${GRACE.id}/remaining-direct-grants?limit=100`,
        ),
      ).toBe(true),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => {
      expectAbsent(screen.queryByRole('dialog', { name: 'Manage Team' }));
    });

    resolveList(
      Response.json({
        data: [
          {
            grantId: '0193b2c4-0000-7000-8000-000000000701',
            assetId: '0193b2c4-0000-7000-8000-000000000702',
            assetTitle: 'Budget plan',
            role: 'viewer',
            grantedBy: null,
            createdAt: AT,
          },
        ],
        nextCursor: null,
      }),
    );
    await tick();
    expectAbsent(screen.queryByText('Direct grants still held'));
    expectAbsent(screen.queryByText('Budget plan'));
  });
});
