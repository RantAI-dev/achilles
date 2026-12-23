// Two editors whose overlapping changes cross late. Every typed character is its own, so what is
// gone, and who meant it, can be told from what each person saw, whatever the code under test does.
import type * as Y from 'yjs';
import { seeded, type Random } from '../../../../../lib/docSync/__tests__/support/randomEdits';
import { block, loaded, p, text } from './helpers';
import { deliver, deliverEarly, deliverTogether, pair, pass, sync, type Person } from './pair';
import { acts, pick } from './randomActs';

const STEPS = 40;
/** Typed characters are taken from here on, each once. */
const FIRST = 0x4e00;

const OWN = /[\u4e00-\u9fff]/g;
const characters = (doc: Y.Doc): Set<string> => new Set(doc.getXmlFragment('default').toString().match(OWN));

export const totals = { typed: 0, lost: 0, reports: 0 };

/** What one run found wrong; every list is empty when the reports are right. */
export interface Faults {
  /** Reported while still to be seen. */
  visible: string[];
  /** Reported though the person did not type it, or meant it to go. */
  unasked: string[];
  /** Gone and never reported. */
  unreported: string[];
  /** Characters only one of the two still shows at the end. */
  apart: string[];
}

export interface Manner {
  /** What the next insertion writes; without it, two characters never used before. */
  write?: (random: Random) => string;
  /** How waiting changes are handed over; without it, in every way of `pair.ts` by chance. */
  hand?: (from: Person, to: Person) => void;
  /** Filled with the reports of each person. */
  lost?: string[][][];
}

export async function run(seed: number, { write, hand, lost: reports }: Manner = {}): Promise<Faults> {
  const faults: Faults = { visible: [], unasked: [], unreported: [], apart: [] };
  const random = seeded(seed);
  const source = loaded(
    p('Shared plan for the launch'),
    block('bulletList', [block('listItem', [p('First')]), block('listItem', [p('Second')])]),
    block('blockquote', [p('Quoted')]),
    block('table', [
      block('tableRow', [block('tableCell', [p('a')]), block('tableCell', [p('b')])]),
      block('tableRow', [block('tableCell', [p('c')]), block('tableCell', [p('d')])]),
    ]),
    block('codeBlock', [text('let total = 0')], { language: 'ts' }),
    p('The end'),
  );
  const people = pair(source);
  await new Promise((done) => setTimeout(done, 0));

  let next = FIRST;
  const typedBy = people.map(() => new Set<string>());
  const meant = new Set<string>();
  // Brought back by the other one's undo or redo: nobody typed it anew, so nobody is owed a report.
  const givenBack = new Set<string>();
  // An action can be refused; only what reached a document can be lost.
  const shown = new Set<string>();
  const reported = people.map(() => new Set<string>());
  const seen = [0, 0];

  const own = (who: number) => (chance: Random) => {
    if (write) return write(chance);
    const made = String.fromCharCode(next++, next++);
    for (const char of made) typedBy[who].add(char);
    return made;
  };
  const actions = people.map((_, who) => acts(own(who), own(who)));

  /** Takes in the new reports of each person, who has just let time pass. */
  const check = () => {
    for (const [who, person] of people.entries()) {
      for (; seen[who] < person.lost.length; seen[who] += 1) {
        // Every reported character counts, also one of the first text, which nobody here typed.
        const chars = [...person.lost[seen[who]].join('')];
        const visible = characters(person.doc);
        faults.visible.push(...chars.filter((char) => visible.has(char)));
        faults.unasked.push(...chars.filter((char) => !typedBy[who].has(char) || meant.has(char)));
        for (const char of chars) reported[who].add(char);
        totals.reports += 1;
      }
    }
  };
  const wait = (person: Person, ms: number) => {
    pass(person, ms);
    check();
  };

  try {
    for (let step = 0; step < STEPS; step += 1) {
      const who = random(2);
      const { doc, editor } = people[who];
      const before = characters(doc);
      pick(random, actions[who])(random, editor);
      const after = characters(doc);
      for (const char of before) if (!after.has(char)) meant.add(char);
      // Brought back by undo or redo, it is wanted again.
      for (const char of after) {
        if (before.has(char)) continue;
        meant.delete(char);
        if (shown.has(char) && !typedBy[who].has(char)) givenBack.add(char);
      }
      for (const char of after) shown.add(char);
      // Mostly nothing arrives, then several at once, so both work on what the other has changed.
      for (let late = random(4) === 0 ? random(5) : 0; late > 0; late -= 1) {
        const from = random(2);
        const way = hand ?? pick(random, [deliver, deliver, deliverTogether, deliverEarly]);
        way(people[from], people[1 - from]);
      }
      if (random(5) === 0) wait(people[random(2)], random(1500));
    }
    // Mends and reports wait their time, and a mend is itself a change to send.
    for (let round = 0; round < 3; round += 1) {
      sync(...people);
      for (const person of people) wait(person, 2000);
    }

    const visible = characters(people[0].doc);
    const other = characters(people[1].doc);
    faults.apart.push(...[...visible, ...other].filter((char) => !visible.has(char) || !other.has(char)));
    for (const [who, typed] of typedBy.entries()) {
      const lost = [...typed].filter(
        (char) => shown.has(char) && !visible.has(char) && !meant.has(char) && !givenBack.has(char),
      );
      faults.unreported.push(...lost.filter((char) => !reported[who].has(char)));
      totals.typed += typed.size;
      totals.lost += lost.length;
    }
  } finally {
    reports?.push(...people.map((person) => person.lost));
    for (const { editor } of people) editor.destroy();
  }
  return faults;
}
