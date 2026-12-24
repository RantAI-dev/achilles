import { expect, test } from 'bun:test';
import type { Stack } from '../../stack/stack.ts';
import { browsersFor } from '../cast.ts';
import { runCase } from '../runCase.ts';
import type { Stage } from '../types.ts';
import { caseOf, madeUpRoom } from './made.ts';

/** A room whose server also takes people without a browser. */
function wiredRoom() {
  const room = madeUpRoom([]);
  const wire = {
    join: (who: string, { room: into }: { room: string }) => Promise.resolve(void room.calls.push(`${who} joins ${into}`)),
    knock: () => Promise.resolve({ status: 401 }),
    leave: (who: string) => Promise.resolve(void room.calls.push(`${who} leaves`)),
  };
  return { ...room, stack: { ...room.stack, wire } as unknown as Stack };
}

test('people without a browser leave after the case, whether it went well or not', async () => {
  for (const good of [true, false]) {
    const room = wiredRoom();
    const run = ({ step, wired }: Stage) => step('ben joins', async () => {
      await wired.join('ben');
      if (!good) throw new Error('something broke');
    });
    const { result } = await runCase(caseOf({ people: [], run }), { ...room, breakIt: false });
    expect(result).toBe(good ? 'pass' : 'fail');
    expect(room.calls).toEqual(['ben joins made-up', 'ben leaves']);
  }
});

test('who only knocked is not inside', async () => {
  const room = wiredRoom();
  const run = async ({ wired }: Stage) => void (await wired.knock('ben', 'none', 'ours', 'join'));
  await runCase(caseOf({ people: [], run }), { ...room, breakIt: false });
  expect(room.calls).toEqual([]);
});

test('a case in which nobody has a browser starts none', () => {
  expect(browsersFor('chrome', new Set())).toEqual([]);
});
