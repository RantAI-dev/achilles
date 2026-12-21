// On a phone the room header floats: Back, a pill with the room's name that opens Details, and calls.
// Truncation is CSS only, so the full title stays in the DOM.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import type { UserProfile } from '../../../types/achilles';
import { ConversationHeader } from '../ConversationHeader';
import { asPhone } from './asPhone';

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

let restore = () => {};
beforeEach(() => {
  restore = asPhone();
});
afterEach(() => {
  cleanup();
  restore();
});

describe('ConversationHeader at a phone width', () => {
  it('keeps the full title in the DOM and lets it truncate', () => {
    renderHeader(conv());
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe(LONG_TITLE);
    expect(heading.className.split(/\s+/)).toContain('truncate');
    expect(heading.parentElement?.className.split(/\s+/)).toContain('min-w-0');
  });

  it('holds Back and Details; what can be done to the group is in Details', () => {
    renderHeader(conv());
    expect(screen.getByRole('button', { name: 'Back to conversations' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Conversation options' }));
  });
});
