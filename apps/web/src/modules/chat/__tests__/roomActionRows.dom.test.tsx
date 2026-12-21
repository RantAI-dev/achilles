// What can be done to the whole group sits at the end of Details on a phone.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation } from '../../../api/clients/chat';
import type { UserProfile } from '../../../types/achilles';
import { RoomActionRows } from '../RoomActions';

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

  // One row per test: a dialog opening and closing takes seconds on a slow machine, and three in a row
  // would pass the 5 s test timeout.
  it.each([
    ['Archive group', 'archive'],
    ['Dissolve group', 'dissolve'],
    ['Leave group', 'leave'],
  ] as const)('runs %s from its row, through its dialog', async (label, call) => {
    const calls: string[] = [];
    const note = (name: string) => () => {
      calls.push(name);
    };
    render(
      <RoomActionRows
        conversation={conv()}
        usersById={USERS_BY_ID}
        membersLoaded
        canArchive
        canDissolve
        onArchive={note('archive')}
        onDissolve={note('dissolve')}
        onLeave={note('leave')}
      />
    );
    // Nothing runs from the row itself: the dialog asks first.
    fireEvent.click(screen.getByRole('button', { name: label }));
    const dialog = await screen.findByRole('dialog');
    expect(calls).toEqual([]);
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === label);
    fireEvent.click(confirm!);
    await waitFor(() => expect(calls).toEqual([call]));
  });

  it('Cancel closes the dialog and runs nothing', async () => {
    let ran = 0;
    render(
      <RoomActionRows conversation={conv()} usersById={USERS_BY_ID} membersLoaded canDissolve onDissolve={() => void (ran += 1)} />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dissolve group' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(ran).toBe(0);
  });
});
