// What follows when a person's role drops below editor while the document is open (close 4403).
import { describe, expect, test } from 'bun:test';
import { append, linesOf } from './support/docs';
import { Harness, joined } from './support/harness';

async function lowered() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  const before = session.getSnapshot().doc;
  h.room.setRole('ada', 'viewer');
  await h.settle();
  return { h, tab, session, before };
}

describe('an editor who is lowered', () => {
  test('goes on reading live, with a clean copy, and sends nothing', async () => {
    const { h, tab, session, before } = await lowered();
    const shot = session.getSnapshot();
    expect([shot.phase, shot.role, shot.editable]).toEqual(['live', 'viewer', false]);
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: true });
    expect(shot.doc).not.toBe(before);
    const other = await joined(h, h.tab('bea'));
    append(other.getSnapshot().doc!, 0, ' for May');
    await h.settle();
    expect(linesOf(session.getSnapshot().doc!)[0]).toBe('Shared plan for May');
    expect(tab.conn().updates()).toEqual([]);
  });

  test('writes again after joining as an editor, and the notice is gone', async () => {
    const { h, tab, session } = await lowered();
    h.room.setRole('ada', 'editor');
    h.room.drop(tab.conn());
    await h.advance(30_000);
    const shot = session.getSnapshot();
    expect([shot.phase, shot.role, shot.editable, shot.notice]).toEqual(['live', 'editor', true, null]);
  });

  test('gets a still copy and no socket after the fourth loss within a minute', async () => {
    const { h, tab, session } = await lowered();
    for (let more = 0; more < 3; more += 1) {
      expect(session.getSnapshot().phase).toBe('live');
      h.room.end(h.room.last(), 4403);
      await h.settle();
    }
    expect(session.getSnapshot().phase).toBe('readOnly');
    const sockets = tab.sockets.length;
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
  });

  test('leaves the room when they leave the document', async () => {
    const h = new Harness();
    const sessions = h.tab().sessions();
    const handle = sessions.open('ada', 'asset-1', 'Weekly plan');
    await h.settle();
    h.room.setRole('ada', 'viewer');
    await h.settle();
    expect(handle.session.getSnapshot()).toMatchObject({ phase: 'live', notice: { kind: 'accessLost' } });
    handle.release();
    await h.advance(60_000);
    expect(h.room.last().closedByClient).toBe(true);
    expect(sessions.open('ada', 'asset-1', 'Weekly plan').session).not.toBe(handle.session);
  });
});

describe('somebody who loses the document altogether', () => {
  test.each(['editor', 'viewer'] as const)('while reading live as %s sees it close, and no socket follows', async (role) => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    if (role === 'viewer') h.room.setRole('ada', role);
    await h.settle();
    expect(session.getSnapshot()).toMatchObject({ phase: 'live', role });
    const sockets = tab.sockets.length;
    h.room.setRole('ada', null);
    await h.settle();
    const shot = session.getSnapshot();
    expect([shot.phase, shot.doc, shot.editable]).toEqual(['stopped', null, false]);
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: false });
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
  });
});
