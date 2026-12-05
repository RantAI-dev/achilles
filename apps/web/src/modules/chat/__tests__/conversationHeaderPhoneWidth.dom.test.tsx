// At 390 px the room header has about 326 px for Back, the title and three buttons. Below sm the
// avatar hides and the title takes the free width. Truncation is CSS only, so the full title stays in the DOM.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import type { UserProfile } from '../../../types/achilles';
import { ConversationHeader } from '../ConversationHeader';

const ALEX = '0193b2c4-0000-7000-8000-00000000a001';
const LONG_TITLE = 'Quarterly launch planning group';
const USERS_BY_ID = new Map<string, UserProfile>();

function conv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: 'c-header-1', kind: 'channel', name: LONG_TITLE, description: '', peer: null, hasExternalGuests: false,
    memberCount: 3, lastSeq: 0, lastReadSeq: 0, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null, ...over,
  };
}

function renderHeader(conversation: Conversation) {
  return render(
    <TooltipProvider>
      <ConversationHeader
        conversation={conversation}
        memberCount={3}
        usersById={USERS_BY_ID}
        onBack={() => {}}
        onOpenGroupInfo={() => {}}
        members={[]}
        membersLoaded
        currentUserId={ALEX}
        onLeave={() => {}}
        canDissolve
        onDissolve={() => {}}
      />
    </TooltipProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('ConversationHeader at a phone width', () => {
  it('hides the avatar below sm and keeps the full title in the DOM', () => {
    renderHeader(conv());

    const avatar = screen.getByTestId('room-header-avatar');
    expect(avatar.className.split(/\s+/)).toContain('max-sm:hidden');

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe(LONG_TITLE);
    expect(heading.className.split(/\s+/)).toContain('truncate');
    expect(heading.className.split(/\s+/)).toContain('min-w-0');

    const titleSide = heading.parentElement as HTMLElement;
    expect(titleSide.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex-1', 'min-w-0']));
  });

  it('keeps Back, Group info with the member count and the options menu', () => {
    renderHeader(conv());

    expect(screen.getByRole('button', { name: 'Back to conversations' })).toBeTruthy();
    const info = screen.getByRole('button', { name: 'Group info' });
    expect(within(info).getByText('3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Conversation options' })).toBeTruthy();
  });
});
