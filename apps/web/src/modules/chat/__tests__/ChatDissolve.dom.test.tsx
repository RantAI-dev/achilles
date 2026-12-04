// W2-11: the room "..." menu offers Dissolve to the channel owner and to an org owner or admin of the
// channel's org, never on a DM, and never to a channel admin, member or guest. Confirm keeps the dialog open on failure.
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import type { UserProfile } from '../../../types/achilles';
import { ConversationHeader } from '../ConversationHeader';
import { canDissolveGroup, type GroupOperatorInput } from '../groupPermissions';

const ALEX = '0193b2c4-0000-7000-8000-00000000a001';
const GROUP_NAME = 'Product Team';
const USERS_BY_ID = new Map<string, UserProfile>();

function conv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: 'c-dissolve-1', kind: 'channel', name: GROUP_NAME, description: '', peer: null, hasExternalGuests: false,
    memberCount: 2, lastSeq: 0, lastReadSeq: 0, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null, ...over,
  };
}

function renderHeader(conversation: Conversation, canDissolve: boolean, onDissolve?: () => Promise<boolean> | void) {
  return render(
    <TooltipProvider>
      <ConversationHeader
        conversation={conversation}
        memberCount={2}
        usersById={USERS_BY_ID}
        onBack={() => {}}
        onOpenGroupInfo={() => {}}
        members={[]}
        membersLoaded
        currentUserId={ALEX}
        onLeave={() => {}}
        canDissolve={canDissolve}
        onDissolve={onDissolve}
      />
    </TooltipProvider>
  );
}

async function menuLabels(user: ReturnType<typeof userEvent.setup>): Promise<string[] | null> {
  const trigger = screen.queryByRole('button', { name: 'Conversation options' });
  if (!trigger) return null;
  await user.click(trigger);
  const labels = (await screen.findAllByRole('menuitem')).map((item) => item.textContent ?? '');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  return labels;
}

afterEach(() => {
  cleanup();
});

describe('Dissolve group menu: visibility by role', () => {
  const cases: Array<{ who: string; input: GroupOperatorInput; kind?: Conversation['kind']; expected: boolean }> = [
    { who: 'channel owner', input: { kind: 'channel', callerRole: 'owner', orgRole: 'member', sameOrg: true }, expected: true },
    { who: 'org admin of the org', input: { kind: 'channel', callerRole: undefined, orgRole: 'admin', sameOrg: true }, expected: true },
    { who: 'org owner of the org', input: { kind: 'channel', callerRole: undefined, orgRole: 'owner', sameOrg: true }, expected: true },
    { who: 'channel admin', input: { kind: 'channel', callerRole: 'admin', orgRole: 'member', sameOrg: true }, expected: false },
    { who: 'member', input: { kind: 'channel', callerRole: 'member', orgRole: 'member', sameOrg: true }, expected: false },
    { who: 'guest', input: { kind: 'channel', callerRole: 'member', orgRole: 'guest', sameOrg: true }, expected: false },
    { who: 'org admin of another org', input: { kind: 'channel', callerRole: undefined, orgRole: 'admin', sameOrg: false }, expected: false },
    { who: 'DM', input: { kind: 'dm', callerRole: 'owner', orgRole: 'owner', sameOrg: true }, expected: false },
  ];

  for (const c of cases) {
    it(`${c.expected ? 'offers' : 'hides'} Dissolve group for ${c.who}`, async () => {
      const user = userEvent.setup();
      const conversation = conv({ kind: c.input.kind === 'dm' ? 'dm' : 'channel' });
      renderHeader(conversation, canDissolveGroup(c.input));
      const labels = await menuLabels(user);
      if (labels === null) {
        // A DM with no leave or archive item has no options menu at all.
        expect(c.expected).toBe(false);
        return;
      }
      expect(labels.includes('Dissolve group')).toBe(c.expected);
    });
  }
});

describe('Dissolve group confirm flow', () => {
  it('names the group and keeps the dialog open while the request fails', async () => {
    const user = userEvent.setup();
    const onDissolve = mock(() => Promise.resolve(false));
    renderHeader(conv(), true, onDissolve);

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Dissolve group' }));
    const dialog = await screen.findByRole('dialog', { name: `Dissolve ${GROUP_NAME}?` });
    expect(within(dialog).getByText(/Members lose access/)).toBeTruthy();
    expect(within(dialog).getByText(/An org admin can restore it/)).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Dissolve group' }));
    await waitFor(() => expect(onDissolve).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('dialog', { name: `Dissolve ${GROUP_NAME}?` })).toBeTruthy());
  });

  it('closes the dialog when the request succeeds', async () => {
    const user = userEvent.setup();
    renderHeader(conv(), true, () => Promise.resolve(true));

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Dissolve group' }));
    const dialog = await screen.findByRole('dialog', { name: `Dissolve ${GROUP_NAME}?` });
    await user.click(within(dialog).getByRole('button', { name: 'Dissolve group' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Dissolve ${GROUP_NAME}?` })).toBeNull());
  });
});
