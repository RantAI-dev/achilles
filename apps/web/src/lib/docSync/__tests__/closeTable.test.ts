import { describe, expect, test } from 'bun:test';
import { classifyEnd, type EndKind } from '../endOfSocket';
import { linesOf, append, pmLines } from './support/docs';
import { Harness, httpError, joined } from './support/harness';

const byCode: Record<number, EndKind> = {
  1000: 'retry',
  1001: 'retry',
  1005: 'retry',
  1006: 'retry',
  1009: 'tooLarge',
  1011: 'retry',
  1012: 'retry',
  1013: 'retry',
  1015: 'retry',
  3000: 'retry',
  3999: 'retry',
  4000: 'unknown',
  4400: 'invalid',
  4401: 'unauthenticated',
  4402: 'unknown',
  4403: 'forbidden',
  4404: 'unknown',
  4408: 'retry',
  4409: 'conflict',
  4413: 'tooCostly',
  4429: 'limited',
  4499: 'unknown',
  4500: 'unknown',
  4999: 'unknown',
};

const byError: Record<string, EndKind> = {
  invalid_request: 'invalid',
  update_too_costly: 'tooCostly',
  permission_denied: 'forbidden',
  unauthenticated: 'unauthenticated',
  conflict: 'conflict',
  state_refetch: 'refetch',
  rate_limited: 'limited',
  timeout: 'retry',
  internal: 'unknown',
  unavailable: 'unknown',
  something_new: 'unknown',
};

const codes = Object.keys(byCode).map(Number);
const errors = Object.keys(byError);
const is44xx = (code: number) => code >= 4400 && code < 4500;

// Plan 13.
describe('classifyEnd', () => {
  test.each(codes)('close %p with no ERROR frame', (code) => {
    expect(classifyEnd({ code, error: null })).toBe(byCode[code]);
  });

  test.each(codes.filter((code) => !is44xx(code)))('the ERROR frame decides before close %p', (code) => {
    for (const error of errors) {
      expect([error, classifyEnd({ code, error })]).toEqual([error, byError[error]]);
    }
  });

  test.each(codes.filter(is44xx))('close %p decides over the ERROR frame', (code) => {
    for (const error of errors) {
      const expected = code === 4409 && error === 'state_refetch' ? 'refetch' : byCode[code];
      expect([error, classifyEnd({ code, error })]).toEqual([error, expected]);
    }
  });
});

/** A joined editor with one change the room has not seen. */
async function withUnsent() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  append(session.getSnapshot().doc!, 1, ' and my words');
  await h.settle();
  return { h, tab, session };
}

const WORDS = 'Second point and my words';

/** The change meets `code` when it is sent. */
async function refused(code: number, error?: string | null) {
  const context = await withUnsent();
  const before = context.session.getSnapshot().doc;
  context.h.room.nextUpdate({ refuse: code, error });
  context.tab.setOnline(true);
  await context.h.settle();
  return { ...context, before };
}

const refusals = [
  ['invalid', 4400, undefined],
  ['tooCostly', 4413, undefined],
  ['tooLarge', 1009, null],
  ['unknown', 4444, 'something_new'],
] as const;

// Plan 16.
describe.each(refusals)('a change refused as %s', (why, code, error) => {
  test('shows the fresh copy read only and says why', async () => {
    const { session, before } = await refused(code, error);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('readOnly');
    expect(shot.editable).toBe(false);
    expect(shot.notice).toEqual({ kind: 'changeRefused', why });
    expect(shot.unsent).toBe(0);
    expect(shot.doc).not.toBe(before);
    expect(linesOf(shot.doc!)).toEqual(['Shared plan', 'Second point']);
  });

  test('offers the words back', async () => {
    const { session } = await refused(code, error);
    const recovery = session.getSnapshot().recovery!;
    expect(pmLines(recovery.blocks)).toEqual([WORDS]);
    expect(recovery.deletionsLost).toBe(false);
  });

  test('does not connect again by itself', async () => {
    const { h, tab } = await refused(code, error);
    const sockets = tab.sockets.length;
    tab.setVisible(false);
    tab.setVisible(true);
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
  });

  test('joins with that copy on continueEditing and never sends the change again', async () => {
    const { h, tab, session } = await refused(code, error);
    const copy = session.getSnapshot().doc;
    session.continueEditing();
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('live');
    expect(shot.editable).toBe(true);
    expect(shot.notice).toBeNull();
    expect(shot.doc).toBe(copy);
    expect(tab.conn().updates()).toEqual([]);
    expect(linesOf(h.room.doc)).toEqual(['Shared plan', 'Second point']);
  });
});

// Plan 17.
describe('a role that no longer writes', () => {
  async function forbidden() {
    const context = await withUnsent();
    // The room lowered the role after its SYNC, so only the UPDATE learns of it.
    context.h.room.nextUpdate({ refuse: 4403 });
    context.tab.setOnline(true);
    await context.h.settle();
    return context;
  }

  test('after 4403 again and again the copy is read only and no socket follows', async () => {
    const { h, tab, session } = await forbidden();
    // The first three within a minute join again: accessLost.test.ts.
    for (let more = 0; more < 3; more += 1) {
      h.room.end(h.room.last(), 4403);
      await h.settle();
    }
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('readOnly');
    expect(shot.editable).toBe(false);
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: true });
    expect(shot.unsent).toBe(0);
    expect(linesOf(shot.doc!)).toEqual(['Shared plan', 'Second point']);
    expect(pmLines(shot.recovery!.blocks)).toEqual([WORDS]);
    const sockets = tab.sockets.length;
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
  });

  test.each(['viewer', 'commenter'] as const)('a SYNC as %s with a change queued joins again with a clean copy', async (role) => {
    const { h, tab, session } = await withUnsent();
    const before = session.getSnapshot().doc;
    h.room.setRole('ada', role);
    const sockets = tab.sockets.length;
    tab.setOnline(true);
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('live');
    expect(shot.role).toBe(role);
    expect(shot.editable).toBe(false);
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: true });
    expect(shot.unsent).toBe(0);
    expect(shot.doc).not.toBe(before);
    expect(linesOf(shot.doc!)).toEqual(['Shared plan', 'Second point']);
    expect(pmLines(shot.recovery!.blocks)).toEqual([WORDS]);
    expect(tab.sockets.length).toBe(sockets + 2);
    expect(tab.sockets[sockets].conn.closedByClient).toBe(true);
    for (const socket of tab.sockets.slice(sockets)) expect(socket.conn.updates()).toEqual([]);
  });

  test('losing the view drops the copy and keeps the words', async () => {
    const { h, tab, session } = await withUnsent();
    tab.setOnline(true);
    h.room.holdSync();
    await h.settle();
    h.room.setRole('ada', null);
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.doc).toBeNull();
    expect(shot.phase).toBe('stopped');
    expect(shot.editable).toBe(false);
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: false });
    expect(pmLines(shot.recovery!.blocks)).toEqual([WORDS]);
  });

  test.each([403, 404])('a %p for the ticket drops the copy', async (status) => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    tab.failTicket(httpError(status, status === 403 ? 'permission_denied' : 'not_found'), Infinity);
    h.room.drop();
    await h.advance(20_000);
    const shot = session.getSnapshot();
    expect(shot.doc).toBeNull();
    expect(shot.phase).toBe('stopped');
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: false });
    expect(tab.sockets.length).toBe(1);
  });

  test.each([403, 404])('a %p for the first read stops the session', async (status) => {
    const h = new Harness();
    const tab = h.tab();
    tab.failState(httpError(status, status === 403 ? 'permission_denied' : 'not_found'), Infinity);
    const session = tab.open();
    await h.advance(10 * 60_000);
    const shot = session.getSnapshot();
    expect(shot.doc).toBeNull();
    expect(shot.phase).toBe('stopped');
    expect(shot.notice).toEqual({ kind: 'accessLost', canRead: false });
    expect(tab.reads.length).toBe(1);
  });
});

// Plan 18.
describe('a refused sign-in', () => {
  const answers = [
    [false, 'signedOut'],
    [true, 'connectionRefused'],
    ['unknown', 'connectionRefused'],
  ] as const;

  test.each(answers)('4401 with the session alive %p keeps the change and says %s', async (alive, kind) => {
    const { h, tab, session } = await withUnsent();
    tab.alive = alive;
    const before = session.getSnapshot().doc;
    h.room.nextUpdate({ refuse: 4401 });
    tab.setOnline(true);
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('stopped');
    expect(shot.editable).toBe(false);
    expect(shot.notice).toEqual({ kind });
    expect(shot.unsent).toBe(1);
    expect(shot.doc).toBe(before);
    const sockets = tab.sockets.length;
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
  });

  test('retry joins again and sends the kept change', async () => {
    const { h, tab, session } = await withUnsent();
    h.room.nextUpdate({ refuse: 4401 });
    tab.setOnline(true);
    await h.settle();
    session.retry();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc)).toEqual(['Shared plan', WORDS]);
  });

  test('a 401 for the ticket keeps the change', async () => {
    const { h, tab, session } = await withUnsent();
    tab.alive = false;
    tab.failTicket(httpError(401, 'unauthenticated'));
    tab.setOnline(true);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('stopped');
    expect(session.getSnapshot().notice).toEqual({ kind: 'signedOut' });
    expect(session.getSnapshot().unsent).toBe(1);
    session.retry();
    await h.settle();
    expect(linesOf(h.room.doc)).toEqual(['Shared plan', WORDS]);
  });

  test('a 401 for the first read stops, and retry reads again', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.alive = false;
    tab.failState(httpError(401, 'unauthenticated'));
    const session = tab.open();
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('stopped');
    expect(session.getSnapshot().notice).toEqual({ kind: 'signedOut' });
    expect(tab.reads.length).toBe(1);
    session.retry();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 22: any other 4xx is an end nothing here understands.
describe('another refusal of HTTP', () => {
  test.each([400, 409, 422])('a %p for the ticket keeps the words and does not connect again', async (status) => {
    const { h, tab, session } = await withUnsent();
    tab.failTicket(httpError(status, 'invalid_request'), Infinity);
    tab.setOnline(true);
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.notice).toEqual({ kind: 'changeRefused', why: 'unknown' });
    expect(shot.phase).toBe('readOnly');
    expect(shot.unsent).toBe(0);
    expect(pmLines(shot.recovery!.blocks)).toEqual([WORDS]);
    const calls = tab.tickets.length;
    await h.advance(10 * 60_000);
    expect(tab.tickets.length).toBe(calls);
  });
});
