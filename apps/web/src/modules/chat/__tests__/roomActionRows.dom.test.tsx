// What can be done to the whole group sits at the end of Details on a phone.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { Conversation } from '../../../api/clients/chat';
import type { UserProfile } from '../../../types/achilles';
import { RoomActionRows } from '../RoomActions';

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

afterEach(() => {
  cleanup();
});

describe('RoomActionRows', () => {
  it('lists Archive, Dissolve and Leave, and waits for the roster', () => {
    const rows = (loaded: boolean) => (
      <RoomActionRows conversation={conv()} usersById={USERS_BY_ID} membersLoaded={loaded} canArchive canDissolve onLeave={() => {}} />
    );
    const { rerender } = render(rows(false));
    const names = ['Archive group', 'Dissolve group', 'Leave group'];
    for (const name of names) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true);
    rerender(rows(true));
    for (const name of names) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false);
  });
});
