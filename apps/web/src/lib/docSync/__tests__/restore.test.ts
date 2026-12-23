import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { DocNotice, DocSession } from '../types';
import { addParagraph, append, fragmentOf, linesOf, paragraph, pmLines, removeBlock, textAt } from './support/docs';
import { Harness, httpError, joined } from './support/harness';
import * as wire from './support/wire';

const LINES = ['Shared plan', 'Second point'];
const docOf = (session: DocSession) => session.getSnapshot().doc!;
const lost = (session: DocSession) => pmLines(session.getSnapshot().recovery?.blocks ?? []);

async function live(lines?: string[]) {
  const h = new Harness({ lines });
  const tab = h.tab();
  const session = await joined(h, tab);
  return { h, tab, session, doc: docOf(session), before: h.room.snapshot() };
}

/** The socket ends for a change nobody will resend, so every queued change meets the fresh state. */
async function end(h: Harness, code = 4400) {
  h.room.end(h.room.last(), code);
  await h.advance(5_000);
}

/** The HELLO of a socket: its generation and state vector. */
const helloOf = (frames: { bytes: Uint8Array }[]) => wire.readGenerationFrame(frames[0].bytes);

// Plan 19.
describe('a conflict', () => {
  test('shows the restored document and offers the lost change back', async () => {
    const { h, tab, session, doc, before } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'not in the restored one');
    h.room.restore(before);
    tab.setOnline(true);
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('live');
    expect(shot.generation).toBe(2);
    expect(shot.doc).not.toBe(doc);
    expect(linesOf(shot.doc!)).toEqual(LINES);
    expect(shot.unsent).toBe(0);
    expect(shot.notice).toEqual({ kind: 'restored', by: 'someone' });
    expect(lost(session)).toEqual(['not in the restored one']);
    expect(helloOf(tab.conn().framesOf(wire.TAG.hello)).generation).toBe(2);
    expect(tab.conn().updates()).toEqual([]);
  });

  test('with nothing queued offers nothing back', async () => {
    const { h, session, doc, before } = await live();
    h.room.restore(before);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().doc).not.toBe(doc);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'someone' });
    expect(session.getSnapshot().recovery).toBeNull();
  });

  test('the notice can be dismissed', async () => {
    const { h, session, before } = await live();
    h.room.restore(before);
    await h.settle();
    session.dismissNotice();
    expect(session.getSnapshot().notice).toBeNull();
  });
});

// Plan 20.
describe('a refetch', () => {
  /** Away with a change while Grace wrote; the join is answered `state_refetch`. */
  async function refetched(typed = ' mine') {
    const context = await live();
    const { h, tab, doc } = context;
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    if (typed) append(doc, 0, typed);
    h.room.edit((fragment) => fragment.push([paragraph('from Grace')]));
    h.room.refetches = 1;
    h.room.holdAcks();
    const reads = tab.reads.length;
    tab.setOnline(true);
    await h.settle();
    return { ...context, reads };
  }

  test('reads the state and does not apply it before the queue is sent', async () => {
    const { tab, session, doc, reads } = await refetched();
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().doc).toBe(doc);
    expect(linesOf(doc)).toEqual(['Shared plan mine', 'Second point']);
    expect(session.getSnapshot().phase).toBe('draining');
  });

  test('sends the queue first, then has everything', async () => {
    const { h, tab, session, doc } = await refetched();
    expect(tab.conn().updates().length).toBe(1);
    h.room.releaseAcks();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().doc).toBe(doc);
    expect(session.getSnapshot().recovery).toBeNull();
    expect(linesOf(doc)).toEqual(['Shared plan mine', 'Second point', 'from Grace']);
    expect(h.room.invalid).toBe(0);
  });

  test('HELLO names the fetched state, which is applied after SYNC', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    h.room.edit((fragment) => fragment.push([paragraph('unseen')]));
    const fetched = Y.encodeStateVectorFromUpdate(h.room.snapshot());
    h.room.refetches = 1;
    h.room.holdSync();
    tab.setOnline(true);
    await h.settle();
    expect(helloOf(tab.conn().framesOf(wire.TAG.hello)).rest).toEqual(fetched);
    expect(linesOf(docOf(session))).toEqual(LINES);
    h.room.releaseSync();
    await h.settle();
    expect(linesOf(docOf(session))).toEqual([...LINES, 'unseen']);
  });

  test('of another generation is handled as a conflict', async () => {
    const { h, tab, session, doc, before } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'mine');
    // The restore happens between the refetch answer and the read that follows it.
    h.room.refetches = 1;
    tab.setOnline(true);
    for (let steps = 0; h.room.refetches > 0 && steps < 100; steps += 1) await h.step();
    h.room.restore(before);
    await h.advance(5_000);
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().doc).not.toBe(doc);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'someone' });
    expect(lost(session)).toEqual(['mine']);
  });

  test('a second one in a row waits', async () => {
    const { h, tab, session } = await live();
    h.room.refetches = 2;
    h.room.drop();
    await h.advance(1_000);
    const sockets = tab.sockets.length;
    // The first socket, the one after the drop, and the one the first refetch asks for at once.
    expect(sockets).toBe(3);
    await h.advance(5_000);
    expect(tab.sockets.length).toBe(4);
    expect(tab.sockets[3].createdAt - tab.sockets[2].createdAt).toBeGreaterThanOrEqual(500);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 21.
describe('what the recovery holds', () => {
  const FOUR = ['one', 'two', 'three', 'four'];

  test('nothing when every change reached the state', async () => {
    const { h, session, doc } = await live();
    h.room.holdAcks();
    addParagraph(doc, 'saved, not yet acknowledged');
    append(doc, 0, '!');
    doc.transact(() => textAt(doc, 1).delete(0, 3));
    await h.settle();
    await end(h);
    expect(session.getSnapshot().notice).toEqual({ kind: 'changeRefused', why: 'invalid' });
    expect(session.getSnapshot().recovery).toBeNull();
  });

  test('only the blocks of the changes that are missing', async () => {
    const { h, session, doc } = await live();
    h.room.holdAcks();
    addParagraph(doc, 'reached');
    await h.settle();
    h.room.nextUpdate({ refuse: 4400 });
    addParagraph(doc, 'missing');
    await h.advance(5_000);
    expect(lost(session)).toEqual(['missing']);
    expect(session.getSnapshot().recovery!.deletionsLost).toBe(false);
  });

  /** Queued while away, so none of it reaches the room. */
  async function away(lines = FOUR) {
    const context = await live(lines);
    context.tab.setOnline(false);
    context.h.room.drop();
    await context.h.settle();
    return context;
  }

  async function refuse(context: Awaited<ReturnType<typeof away>>) {
    context.h.room.nextUpdate({ refuse: 4400 });
    context.tab.setOnline(true);
    await context.h.advance(5_000);
  }

  test('each block once, in document order, with its whole text', async () => {
    const context = await away();
    append(context.doc, 2, ' c');
    append(context.doc, 0, ' a');
    append(context.doc, 2, ' cc');
    await refuse(context);
    expect(lost(context.session)).toEqual(['one a', 'three c cc']);
  });

  test('the blocks as ProseMirror nodes with their marks', async () => {
    const context = await away();
    context.doc.transact(() => textAt(context.doc, 1).format(0, 3, { bold: {} }));
    await refuse(context);
    expect(context.session.getSnapshot().recovery!.blocks).toMatchObject([
      { type: 'paragraph', content: [{ type: 'text', text: 'two', marks: [{ type: 'bold' }] }] },
    ]);
  });

  test('no block that no longer exists', async () => {
    const context = await away();
    addParagraph(context.doc, 'short lived');
    removeBlock(context.doc, 4);
    append(context.doc, 1, ' kept');
    await refuse(context);
    expect(lost(context.session)).toEqual(['two kept']);
  });

  test('a lost deletion inside a block', async () => {
    const context = await away();
    context.doc.transact(() => textAt(context.doc, 2).delete(0, 2));
    await refuse(context);
    expect(context.session.getSnapshot().recovery!.deletionsLost).toBe(true);
    expect(lost(context.session)).toEqual(['ree']);
  });

  test('a lost deletion of a whole block', async () => {
    const context = await away();
    removeBlock(context.doc, 1);
    await refuse(context);
    expect(context.session.getSnapshot().recovery).toEqual({ blocks: [], deletionsLost: true });
  });

  test('compares with a state of another generation too', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    addParagraph(doc, 'kept by the restore');
    await h.settle();
    const withIt = h.room.snapshot();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'not kept');
    h.room.restore(withIt);
    tab.setOnline(true);
    await h.advance(5_000);
    expect(lost(session)).toEqual(['not kept']);
  });

  test('every change when the state cannot be read, at once', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    addParagraph(doc, 'did reach the room');
    await h.settle();
    tab.failState(httpError(503, 'unavailable'), 3);
    h.room.end(h.room.last(), 4400);
    await h.settle();
    expect(lost(session)).toEqual(['did reach the room']);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(lost(session)).toEqual(['did reach the room']);
  });

  test('a new one adds to one that was not dismissed', async () => {
    const context = await away();
    append(context.doc, 3, ' first');
    await refuse(context);
    context.session.continueEditing();
    await context.h.settle();
    context.h.room.nextUpdate({ refuse: 4400 });
    append(docOf(context.session), 0, ' second');
    await context.h.advance(5_000);
    expect(lost(context.session).sort()).toEqual(['four first', 'one second']);
  });

  test('is gone once dismissed', async () => {
    const context = await away();
    append(context.doc, 3, ' first');
    await refuse(context);
    context.session.dismissRecovery();
    expect(context.session.getSnapshot().recovery).toBeNull();
  });
});

// Plan 23.
describe('a restore started here', () => {
  /** Counts how often a restored notice appears. */
  function notices(session: DocSession) {
    const seen: DocNotice[] = [];
    let last: DocNotice | null = session.getSnapshot().notice;
    session.subscribe(() => {
      const next = session.getSnapshot().notice;
      if (next?.kind === 'restored' && last?.kind !== 'restored') seen.push(next);
      last = next;
    });
    return seen;
  }

  async function started() {
    const context = await live();
    const reads = context.tab.reads.length;
    const seen = notices(context.session);
    context.session.restoreStarted();
    return { ...context, reads, seen };
  }

  test('locks the editor', async () => {
    const { session } = await started();
    expect(session.getSnapshot().editable).toBe(false);
  });

  test('a conflict before the outcome reloads at once and keeps its notice', async () => {
    const { h, tab, session, doc, before, reads } = await started();
    h.room.restore(before);
    await h.settle();
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().doc).not.toBe(doc);
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().editable).toBe(false);
  });

  test('restored after the conflict is said once, by me', async () => {
    const { h, tab, session, before, reads, seen } = await started();
    h.room.restore(before);
    await h.settle();
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' });
    expect(session.getSnapshot().editable).toBe(true);
    expect(seen.length).toBe(1);
    expect(tab.reads.length).toBe(reads + 1);
  });

  test('restored before the conflict leaves the reload to the conflict', async () => {
    const { h, tab, session, before, reads, seen } = await started();
    h.room.restore(before);
    session.restoreSettled({ kind: 'restored', generation: 2 });
    expect(tab.reads.length).toBe(reads);
    await h.settle();
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' });
    expect(session.getSnapshot().editable).toBe(true);
    expect(seen.length).toBe(1);
    expect(tab.reads.length).toBe(reads + 1);
  });

  test('a later generation than the restored one was restored by someone', async () => {
    const { h, session, before } = await started();
    h.room.restore(before);
    h.room.restore(before);
    await h.settle();
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(session.getSnapshot().generation).toBe(3);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'someone' });
  });

  test('a failed one unlocks the editor', async () => {
    const { h, tab, session, doc, reads } = await started();
    session.restoreSettled({ kind: 'failed' });
    await h.settle();
    expect(session.getSnapshot().editable).toBe(true);
    expect(session.getSnapshot().doc).toBe(doc);
    expect(session.getSnapshot().notice).toBeNull();
    expect(tab.reads.length).toBe(reads);
  });

  test('a conflict that waited for a failed one was someone else', async () => {
    const { h, session, before } = await started();
    h.room.restore(before);
    await h.settle();
    session.restoreSettled({ kind: 'failed' });
    await h.settle();
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'someone' });
    expect(session.getSnapshot().editable).toBe(true);
  });

  test.each([2, null])('a waiting conflict of an unclear one (%p) is unknown', async (generation) => {
    const { h, session, before } = await started();
    h.room.restore(before);
    await h.settle();
    session.restoreSettled({ kind: 'unclear', generation });
    await h.settle();
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'unknown' });
    expect(session.getSnapshot().editable).toBe(true);
  });

  test('a later conflict of an unclear one is unknown', async () => {
    const { h, session, before } = await started();
    session.restoreSettled({ kind: 'unclear', generation: null });
    await h.settle();
    expect(session.getSnapshot().editable).toBe(true);
    expect(session.getSnapshot().notice).toBeNull();
    h.room.restore(before);
    await h.settle();
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'unknown' });
  });

  test('a conflict for the loaded generation only joins again', async () => {
    const { h, session, before } = await started();
    h.room.restore(before);
    await h.settle();
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    session.dismissNotice();
    h.room.end(h.room.last(), 4409);
    await h.advance(5_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().recovery).toBeNull();
  });

  test('waits for its conflict while the socket will come back by itself', async () => {
    const { h, tab, session, before, reads } = await started();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    h.room.restore(before);
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(tab.reads.length).toBe(reads);
    tab.setOnline(true);
    await h.settle();
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' });
  });

  // No socket, and none will come: nothing else would reload.
  const withoutSocket = {
    stopped: async (h: Harness) => {
      h.room.end(h.room.last(), 4401);
      await h.settle();
    },
    readOnly: async (h: Harness) => {
      h.room.end(h.room.last(), 4400);
      await h.settle();
    },
    paused: async (h: Harness) => {
      h.room.limit = 'onAuth';
      h.room.drop();
      await h.advance(3 * 60_000);
    },
  };

  test.each(['stopped', 'readOnly', 'paused'] as const)('reads the state once when %s', async (phase) => {
    const { h, tab, session, doc, before } = await live();
    await withoutSocket[phase](h);
    expect(session.getSnapshot().phase).toBe(phase);
    session.restoreStarted();
    h.room.restore(before);
    const reads = tab.reads.length;
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().doc).not.toBe(doc);
  });

  test('keeps the queued change as a recovery when there is no socket', async () => {
    const { h, tab, session, doc, before } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'queued when it stopped');
    h.room.nextUpdate({ refuse: 4401 });
    tab.setOnline(true);
    await h.settle();
    session.restoreStarted();
    h.room.restore(before);
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(lost(session)).toEqual(['queued when it stopped']);
    expect(fragmentOf(docOf(session)).length).toBe(2);
  });
});
