// Two people write in one document while the network misbehaves. The seeds are fixed, so a failure
// repeats; the random choices are in support/randomEdits.ts.
import { describe, expect, test } from 'bun:test';
import { SERVER_ORIGIN } from '../types';
import { fragmentOf, ownUpdates } from './support/docs';
import type { UpdateFault } from './support/fakeRoom';
import { Harness, joined, type Tab } from './support/harness';
import { contentOf, fillShared, Ledger, lettersWrong, seeded, Writer, type Random } from './support/randomEdits';

const SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];
const STEPS = 220;
const FAULTS: UpdateFault[] = ['dropBeforeCommit', 'dropAfterCommit', 'dropAfterAck'];

async function person(h: Harness, userId: string, writer: Writer) {
  const tab = h.tab(userId);
  const session = await joined(h, tab);
  const doc = session.getSnapshot().doc!;
  return { tab, session, doc, writer, emitted: ownUpdates(doc, SERVER_ORIGIN) };
}

type Person = Awaited<ReturnType<typeof person>>;

const lose = (h: Harness, tab: Tab) => h.room.drop(tab.sockets.at(-1)!.conn);

function retryIfStuck({ session }: Person): void {
  if (session.getSnapshot().notice?.kind === 'cannotSend') session.retry();
}

async function step(h: Harness, random: Random, who: Person): Promise<void> {
  const roll = random(100);
  if (roll < 55) {
    if (who.session.getSnapshot().editable) who.writer.act(who.doc);
  } else if (roll < 66) {
    for (let events = random(6); events >= 0; events -= 1) await h.step();
  } else if (roll < 73) await h.advance(random(3_000));
  else if (roll < 77) h.room.nextUpdate(FAULTS[random(FAULTS.length)]);
  else if (roll < 81) h.room.holdAcks();
  else if (roll < 86) h.room.releaseAcks();
  else if (roll < 89) {
    who.tab.setOnline(false);
    lose(h, who.tab);
  } else if (roll < 96) who.tab.setOnline(true);
  else lose(h, who.tab);
  retryIfStuck(who);
}

/** The network heals, and time passes until both have nothing left to send. */
async function heal(h: Harness, people: Person[]): Promise<void> {
  h.room.clearFaults();
  h.room.releaseAcks();
  for (const { tab } of people) tab.setOnline(true);
  const done = () => people.every(({ session }) => session.getSnapshot().phase === 'live' && session.getSnapshot().unsent === 0);
  for (let round = 0; round < 40 && !done(); round += 1) {
    await h.advance(20_000);
    people.forEach(retryIfStuck);
  }
  await h.advance(5_000);
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/**
 * Every UPDATE frame holds exactly the bytes of one change the document emitted, a socket sends them
 * in the order they were made with none left out, and every change was sent.
 */
function framesWrong({ tab, emitted }: Person): string[] {
  const index = new Map(emitted.map((update, i) => [hex(update), i]));
  const sent = new Set<number>();
  const wrong: string[] = [];
  tab.sockets.forEach((socket, number) => {
    let previous: number | undefined;
    for (const update of socket.conn.updates()) {
      const at = index.get(hex(update));
      if (at === undefined) wrong.push(`socket ${number}: bytes the document never emitted`);
      else if (previous !== undefined && at !== previous + 1) wrong.push(`socket ${number}: change ${at} after ${previous}`);
      if (at !== undefined) sent.add(at);
      previous = at;
    }
  });
  if (sent.size !== emitted.length) wrong.push(`${emitted.length - sent.size} changes never sent`);
  return wrong;
}

describe('two writers over a poor network', () => {
  test.each(SEEDS)('end with one document that keeps every letter (seed %p)', async (seed) => {
    const h = new Harness();
    fillShared(h.room.doc);
    const random = seeded(seed);
    const ledger = new Ledger();
    const people = [
      await person(h, 'ada', new Writer(random, ledger, 0)),
      await person(h, 'grace', new Writer(random, ledger, 1)),
    ];
    for (let i = 0; i < STEPS; i += 1) await step(h, random, people[random(people.length)]);
    await heal(h, people);

    const room = contentOf(fragmentOf(h.room.doc));
    for (const who of people) {
      const shot = who.session.getSnapshot();
      expect([shot.phase, shot.unsent]).toEqual(['live', 0]);
      expect(shot.doc).toBe(who.doc);
      expect(contentOf(fragmentOf(who.doc))).toEqual(room);
      expect(framesWrong(who)).toEqual([]);
    }
    expect(lettersWrong(h.room.doc, ledger)).toEqual({ missing: [], repeated: [], returned: [] });
    expect(h.room.invalid).toBe(0);
    // The run did write and did lose connections.
    expect(ledger.alive.size).toBeGreaterThan(20);
    expect(people.reduce((sum, who) => sum + who.tab.sockets.length, 0)).toBeGreaterThan(6);
  });
});
