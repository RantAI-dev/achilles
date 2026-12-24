// Who sees the comments of a deck, and how that follows a role that changes while the deck is open.
import { afterEach, describe, expect, it } from 'bun:test';
import { act } from '@testing-library/react';
import { ALEX_ID, listed, openCommented, panel, resetDemo, settle, thread, type Commented } from './support';

afterEach(() => resetDemo());

/** A server that has decks but no comments on them. */
const SERVER_DOOR = ['workspace', 'docs.versions'];
const asked = (doc: Commented) => doc.requests.filter((request) => request.includes('comment') || request.includes('mention'));

/** The role is told at the next join. */
async function rejoin(doc: Commented, role: 'viewer' | 'commenter') {
  doc.h.room.setRole(ALEX_ID, role);
  await act(async () => {
    doc.h.room.drop();
    await doc.h.advance(5_000);
  });
  await settle(doc);
}

describe('the comments of a deck', () => {
  it('are not there for a viewer, and nothing is asked of the server', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    await thread(doc, 's1', null, 'For the team');
    expect(panel() === null).toBe(true);
    expect(asked(doc)).toStrictEqual([]);
  }, 20000);

  it('are read by a commenter', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'commenter') });
    await thread(doc, 's1', null, 'For the team');
    expect(listed()).toStrictEqual(['For the team']);
  }, 20000);

  it('go with a right that is lowered, and come with one that is raised', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    await thread(doc, 's1', null, 'For the team');
    await rejoin(doc, 'commenter');
    expect(listed()).toStrictEqual(['For the team']);
    await rejoin(doc, 'viewer');
    expect(panel() === null).toBe(true);
  }, 20000);

  it('are not there where the server has none for decks', async () => {
    const doc = await openCommented({ mount: { access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR } } });
    expect(panel() === null).toBe(true);
    expect(asked(doc)).toStrictEqual([]);
  }, 20000);
});
