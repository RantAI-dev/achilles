import { expectAbsent } from '../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import teamsFixture from '../../../demo/fixtures/teams.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { resetAllStores } from '../../../store/resetRegistry';
import { useAchilles } from '../../../store/AchillesContext';
import { ApprovalsModule } from '../ApprovalsModule';
import { TeamIntake } from '../TeamIntake';
import { useRequests } from '../useRequests';
import {
  readerSetup,
  renderOnDemo,
  tick,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

let shell: ReturnType<typeof useAchilles>;
let requests: ReturnType<typeof useRequests>;

function Probe() {
  shell = useAchilles();
  requests = useRequests();
  return null;
}

function mount(dataSource: WorkspaceDataSource = seedWorkspaceDataSource) {
  const setup = readerSetup();
  renderOnDemo(
    setup,
    (
      <>
        <Probe />
        <ApprovalsModule />
      </>
    ),
    { dataSource }
  );
  return setup;
}

function mountTeamIntake(teamName: string) {
  const setup = readerSetup();
  const teamId = teamsFixture.find((team) => team.name === teamName)!.id;
  renderOnDemo(
    setup,
    (
      <>
        <Probe />
        <TeamIntake teamId={teamId} />
      </>
    )
  );
  return { setup, teamId };
}

function changeValue(el: HTMLElement, value: string) {
  fireEvent.change(el, { target: { value } });
}

const userId = (name: string) => shell.users.find((u) => u.name === name)!.id;

async function pick(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  const item = await screen.findByRole('option', { name: option });
  await user.click(item);
}

async function openService(
  user: ReturnType<typeof userEvent.setup>,
  serviceName: string
) {
  await user.click(screen.getByRole('tab', { name: 'Catalog' }));
  await user.click(screen.getByRole('button', { name: new RegExp(serviceName) }));
  return screen.findByRole('dialog');
}

const LONG = 15000;

function fillRequest(
  dialog: HTMLElement,
  title: string,
  details: string
) {
  changeValue(within(dialog).getByLabelText('Title'), title);
  changeValue(within(dialog).getByLabelText('Details'), details);
}

async function submitDialog(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));
}

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(15);
});

describe('Requests catalog, intake, and triage', () => {
  it('shows the catalog services and submits typed requests', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Catalog' }));
    for (const name of [
      'Request work',
      'Purchase equipment',
      'Time off',
      'System access',
      'Product feedback',
    ]) {
      expect(screen.getByRole('button', { name: new RegExp(name) })).toBeTruthy();
    }
    const dialog = await openService(user, 'Product feedback');
    await fillRequest(dialog, 'Bulk export missing', 'Customers need CSV export.');
    const before = { tasks: shell.tasks.length, approvals: shell.approvals.length };
    await submitDialog(user, dialog);
    expect(await screen.findByRole('heading', { name: 'Bulk export missing' })).toBeTruthy();
    expect(screen.getAllByText('Routed to Discovery').length).toBeGreaterThan(0);
    expect(shell.tasks.length).toBe(before.tasks);
    expect(shell.approvals.length).toBe(before.approvals);
    expectAbsent(screen.queryByRole('button', { name: /Open work item/ }));
  }, LONG);

  it('accepts a team request into one work item and preserves the reporter', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    await pick(user, 'Destination team', 'Engineering');
    await fillRequest(dialog, 'Review assets', 'Check the launch assets.');
    await submitDialog(user, dialog);

    expect(await screen.findByRole('heading', { name: 'Review assets' })).toBeTruthy();
    expect(screen.getAllByText('Waiting for triage').length).toBeGreaterThan(0);
    const created = requests.views.find((v) => v.title === 'Review assets')!;
    expect(created.service).toBe('work');
    expect(created.reporterId).toBe(userId('Alex Morgan'));

    await user.click(screen.getByRole('tab', { name: 'Team inbox' }));
    const row = await screen.findByRole('button', { name: /Review assets/ });
    await user.click(row);
    await pick(user, 'Priority', 'High');
    await user.click(screen.getByRole('button', { name: 'Accept' }));

    const tasks = shell.tasks.filter((t) => t.sourceEntityId === created.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reporterId).toBe(userId('Alex Morgan'));
    expect(tasks[0].teamId).toBe(teamsFixture.find((t) => t.name === "Engineering")!.id);
    expect(tasks[0].priority).toBe('high');
    expect(tasks[0].status).toBe('todo');

    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    expect(screen.getAllByText('Accepted').length).toBeGreaterThan(0);
    expect(screen.getAllByText('In progress').length).toBeGreaterThan(0);
    const open = screen.getByRole('button', { name: /Open work item/ });
    await user.click(open);
    expect(shell.activeModule).toBe('tasks');
    expect(shell.selectedTaskId).toBe(tasks[0].id);
  }, LONG);

  it('requests a revision, resubmits, then declines without creating work', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    await fillRequest(dialog, 'Check launch FAQ', 'Review the FAQ answers.');
    await submitDialog(user, dialog);
    const before = shell.tasks.length;

    await user.click(screen.getByRole('tab', { name: 'Team inbox' }));
    await user.click(await screen.findByRole('button', { name: /Check launch FAQ/ }));
    await user.click(screen.getByRole('button', { name: 'More decisions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Request revision' }));
    changeValue(
      screen.getByLabelText('What should the reporter revise?'),
      'Add the FAQ link.'
    );
    await user.click(screen.getByRole('button', { name: 'Send revision request' }));

    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    expect(screen.getAllByText('Revision requested').length).toBeGreaterThan(0);
    changeValue(screen.getByLabelText('Revision note'), 'Added link');
    await user.click(screen.getByRole('button', { name: 'Resubmit revision' }));
    expect(screen.getAllByText('Waiting for triage').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('tab', { name: 'Team inbox' }));
    await user.click(await screen.findByRole('button', { name: /Check launch FAQ/ }));
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    changeValue(screen.getByLabelText('Reason for declining'), 'Covered by the handbook.');
    await user.click(screen.getByRole('button', { name: 'Decline request' }));
    expect(shell.tasks.length).toBe(before);

    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    expect(screen.getAllByText('Declined').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Covered by the handbook/).length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('button', { name: /Open work item/ }));
  }, LONG);

  it('moves a request to another team queue and marks a duplicate without adding work', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    await fillRequest(dialog, 'Audit onboarding emails', 'Check every step.');
    await submitDialog(user, dialog);
    const before = shell.tasks.length;

    await user.click(screen.getByRole('tab', { name: 'Team inbox' }));
    await user.click(await screen.findByRole('button', { name: /Audit onboarding emails/ }));
    await user.click(screen.getByRole('button', { name: 'More decisions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to another team' }));
    await pick(user, 'Destination team', 'Finance & Ops');
    changeValue(screen.getByLabelText('Reason for moving'), 'Finance owns the sender.');
    await user.click(screen.getByRole('button', { name: 'Move to team' }));

    await user.click(await screen.findByRole('button', { name: /Audit onboarding emails/ }));
    await user.click(screen.getByRole('button', { name: 'More decisions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Mark as duplicate' }));
    await user.click(screen.getByRole('button', { name: 'Mark duplicate' }));
    expect(shell.tasks.length).toBe(before);

    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    expect(screen.getAllByText('Duplicate').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Open work item/ })).toBeTruthy();
  }, LONG);
});

describe('Requests approvals and fulfillment', () => {
  it('approves a purchase through the authoritative chain and opens one fulfillment task', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Purchase equipment');
    await fillRequest(dialog, 'Camera stand', 'For the studio kit.');
    await submitDialog(user, dialog);

    const created = shell.approvals.find((a) => a.title === 'Camera stand')!;
    const alex = userId('Alex Morgan');
    const chris = userId('Chris Walker');
    const elena = userId('Elena Rossi');
    expect(created.requesterId).toBe(alex);
    expect(created.chain.find((s) => s.state === 'current')?.approverId).toBe(chris);

    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /Camera stand/ }));
    expect(screen.getByText(/Waiting for Chris Walker/)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Approve request' }));

    act(() => shell.switchCurrentUser(chris));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Approve request' })).toBeTruthy()
    );
    await user.click(screen.getByRole('button', { name: 'Approve request' }));

    act(() => shell.switchCurrentUser(elena));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Approve request' })).toBeTruthy()
    );
    await user.click(screen.getByRole('button', { name: 'Approve request' }));

    const tasks = shell.tasks.filter((t) => t.sourceEntityId === created.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reporterId).toBe(alex);
    expect(tasks[0].status).toBe('in_progress');
    expect(shell.approvals.find((a) => a.id === created.id)?.status).toBe('approved');

    act(() => shell.switchCurrentUser(alex));
    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    await waitFor(() =>
      expect(screen.getAllByText('Approved').length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('In progress').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Open fulfillment task/ })).toBeTruthy();

    let retry = { ok: false };
    act(() => {
      retry = requests.ops.retryFulfillment(created.id);
    });
    expect(retry.ok).toBe(true);
    expect(shell.tasks.filter((t) => t.sourceEntityId === created.id)).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Confirm fulfillment' }));
    await waitFor(() =>
      expect(screen.getAllByText('Resolved').length).toBeGreaterThan(0)
    );
    expect(shell.tasks.find((t) => t.id === tasks[0].id)?.status).toBe('done');
    act(() => {
      shell.updateTask(tasks[0].id, { status: 'in_progress', completed: false });
    });
    await waitFor(() =>
      expect(screen.getAllByText('In progress').length).toBeGreaterThan(0)
    );
  }, LONG);

  it('resolves time off on approval without creating a work item', async () => {
    mount();
    const user = userEvent.setup();
    const before = shell.tasks.length;
    const dialog = await openService(user, 'Time off');
    await fillRequest(dialog, 'Personal day', 'Family appointment.');
    await submitDialog(user, dialog);

    const created = shell.approvals.find((a) => a.title === 'Personal day')!;
    const chris = userId('Chris Walker');
    const alex = userId('Alex Morgan');
    act(() => shell.switchCurrentUser(chris));
    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /Personal day/ }));
    await user.click(screen.getByRole('button', { name: 'Approve request' }));
    expect(shell.approvals.find((a) => a.id === created.id)?.status).toBe('approved');
    expect(shell.tasks.length).toBe(before);

    act(() => shell.switchCurrentUser(alex));
    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    await waitFor(() =>
      expect(screen.getAllByText('Approved').length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('Resolved').length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('button', { name: /Open fulfillment task/ }));
    expectAbsent(screen.queryByRole('button', { name: /Open work item/ }));
  }, LONG);

  it('never allows self-approval even when a chain lists the requester', async () => {
    const base = seedWorkspaceDataSource.loadInitialSnapshot();
    const alex = base.users.find((u) => u.name === 'Alex Morgan')!;
    const selfApproval = {
      id: 'self-approval-test',
      code: 'APR-2026-099',
      title: 'Self approval guard',
      category: 'Purchase Request' as const,
      requesterId: alex.id,
      amount: '$10',
      summary: 'A request whose chain points at the requester.',
      submittedAt: 'Today, 10:00',
      status: 'pending' as const,
      chatChannelId: '',
      chain: [
        { approverId: alex.id, roleLabel: 'Requester · Product', state: 'approved' as const },
        { approverId: alex.id, roleLabel: 'Product Manager', state: 'current' as const },
      ],
    };
    const dataSource: WorkspaceDataSource = {
      id: 'self-approval-source',
      mode: 'demo',
      loadInitialSnapshot: () => ({ ...base, approvals: [selfApproval, ...base.approvals] }),
    };
    mount(dataSource);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /Self approval guard/ }));
    expect(screen.getByText('Self-approval is disabled for this request.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Approve request' }));
    const result = requests.ops.decideApproval(selfApproval.id, 'approve');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/own request/i);
    expect(shell.approvals.find((a) => a.id === selfApproval.id)?.status).toBe('pending');
  }, LONG);

  it('keeps personal obligations visible while a project focus is active', async () => {
    mount();
    const user = userEvent.setup();
    const target = shell.projects.find((p) => p.name === 'Website Redesign')!;
    act(() => shell.setActiveProjectScope(target.id));
    expect(screen.getAllByText('APR-2026-041').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/New 27" Monitor/).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /Track webinar conversions/ }));
    expect(screen.getAllByRole('heading', { name: 'Track webinar conversions' }).length).toBeGreaterThan(0);
  }, LONG);

  it('opens an existing approval deep link from notifications', async () => {
    mount();
    act(() => shell.navigateToEntity('approvals', 'be6dfa5c-7630-52e2-8623-5b0d996809c4'));
    expect(
      await screen.findByRole('heading', { name: /Figma Team Plan Renewal/ })
    ).toBeTruthy();
    expect(screen.getAllByText('Approved').length).toBeGreaterThan(0);
  }, LONG);

  it('replays a purchase decision without creating a second fulfillment task', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Purchase equipment');
    await fillRequest(dialog, 'Replay purchase', 'Check duplicate fulfillment.');
    await submitDialog(user, dialog);
    const created = shell.approvals.find((a) => a.title === 'Replay purchase')!;
    act(() => shell.switchCurrentUser(userId('Chris Walker')));
    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /Replay purchase/ }));
    await user.click(screen.getByRole('button', { name: 'Approve request' }));
    act(() => shell.switchCurrentUser(userId('Elena Rossi')));
    const stepKey = 'replay-key';
    let first = { ok: false, replayed: false as boolean | undefined };
    let second = { ok: false, replayed: false as boolean | undefined };
    act(() => {
      first = requests.ops.decideApproval(created.id, 'approve', { receiptKey: stepKey });
      second = requests.ops.decideApproval(created.id, 'approve', { receiptKey: stepKey });
    });
    expect(first.ok).toBe(true);
    expect(second.replayed).toBe(true);
    const tasks = shell.tasks.filter((t) => t.sourceEntityId === created.id);
    expect(tasks).toHaveLength(1);
    expect(shell.approvals.find((a) => a.id === created.id)?.status).toBe('approved');
  }, LONG);

  it('shares requests across demo personas for triage and keeps the reporter', async () => {
    mount();
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    await pick(user, 'Destination team', 'Engineering');
    await fillRequest(dialog, 'Rotation checklist', 'Document the on-call handover.');
    await submitDialog(user, dialog);
    const created = requests.views.find((v) => v.title === 'Rotation checklist')!;

    act(() => shell.switchCurrentUser(userId('Jordan Lee')));
    await user.click(screen.getByRole('tab', { name: 'Team inbox' }));
    await user.click(await screen.findByRole('button', { name: /Rotation checklist/ }));
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    const task = shell.tasks.find((t) => t.sourceEntityId === created.id)!;
    expect(task.reporterId).toBe(userId('Alex Morgan'));
    expect(task.assigneeId).toBe(userId('Jordan Lee'));

    act(() => shell.switchCurrentUser(userId('Alex Morgan')));
    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    expect((await screen.findAllByText('Accepted')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('In progress').length).toBeGreaterThan(0);
  }, LONG);

  it('requests changes on an approval, resubmits as the reporter and keeps version history', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /New 27" Monitor/ }));
    changeValue(screen.getByLabelText('Decision note'), 'Add the vendor quote.');
    await user.click(screen.getByRole('button', { name: 'Request changes' }));
    const requested = shell.approvals.find((a) => a.code === 'APR-2026-041')!;
    expect(requested.status).toBe('pending');

    act(() => shell.switchCurrentUser(userId('David Kim')));
    await user.click(screen.getByRole('tab', { name: 'Submitted' }));
    await user.click(await screen.findByRole('button', { name: /New 27" Monitor/ }));
    expect((await screen.findAllByText('Changes requested')).length).toBeGreaterThan(0);
    changeValue(screen.getByLabelText('Revision note'), 'Added the quote.');
    await user.click(screen.getByRole('button', { name: 'Resubmit revision' }));
    expect((await screen.findAllByText('Waiting for approval')).length).toBeGreaterThan(0);

    act(() => shell.switchCurrentUser(userId('Alex Morgan')));
    await user.click(screen.getByRole('tab', { name: 'Approvals' }));
    await user.click(await screen.findByRole('button', { name: /New 27" Monitor/ }));
    expect(screen.getByText('v2')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Approve request' }));
    const updated = shell.approvals.find((a) => a.id === requested.id)!;
    expect(updated.chain.find((s) => s.state === 'current')?.approverId).toBe(userId('Elena Rossi'));
    const view = requests.views.find((v) => v.id === requested.id)!;
    expect(view.history.map((h) => h.kind)).toEqual(
      expect.arrayContaining(['changes_requested', 'revised', 'approved'])
    );
  }, LONG);
});

describe('TeamIntake scope', () => {
  it('renders only that team queue and respects triage permission', async () => {
    mountTeamIntake('Engineering');
    expect(screen.getByRole('heading', { level: 1, name: 'Intake' })).toBeTruthy();
    expect((await screen.findAllByText('Track webinar conversions')).length).toBeGreaterThan(0);
    expectAbsent(screen.queryByText('Create a comparison sheet'));
    act(() => shell.switchCurrentUser(userId('David Kim')));
    expect(
      await screen.findByText(
        'Only the Engineering lead or an organization admin can triage this queue.'
      )
    ).toBeTruthy();
  }, LONG);

  it('moves an accepted request from Waiting to Resolved', async () => {
    const user = userEvent.setup();
    mountTeamIntake('Engineering');
    const waiting = await screen.findByRole('region', { name: 'Waiting' });
    expect(within(waiting).getByText('Track webinar conversions')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    const resolved = await screen.findByRole('region', { name: 'Resolved' });
    expect(within(resolved).getByText('Track webinar conversions')).toBeTruthy();
    expectAbsent(screen.queryByRole('region', { name: 'Waiting' }));
  }, LONG);

  it('refuses guests in demo Requests without showing New request or workflow tabs', async () => {
    mount();
    const guest = shell.users.find((u) => u.orgRole === 'guest')!;
    act(() => shell.switchCurrentUser(guest.id));
    expect(
      await screen.findByText(
        'External guest accounts do not have access to internal request workflows.'
      )
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /New request/i }));
    expectAbsent(screen.queryByRole('tablist', { name: 'Requests views' }));
  }, LONG);
});
