import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Stack } from '../../stack/stack.ts';
import type { ServerRecipe } from '../../types.ts';
import { driveCase, driveSide } from '../drive.ts';

const T = 1_700_000_000_000;
const up = { sentPackets: 1, sentBytes: 900, droppedPackets: 0, bypassedPackets: 0 };

afterEach(() => void setSystemTime());

/** A stack with a clock of its own: a wait takes no time, and muting her microphone takes 700 ms. */
function stack(): Stack {
  let now = T;
  const pass = (ms: number) => {
    now += Math.max(0, ms);
    setSystemTime(new Date(now));
  };
  pass(0);
  return {
    out: '/nowhere',
    tell: async (_: string, name: string, needs: { source: string; muted?: boolean }) => {
      if (name === 'mute' && needs.muted && needs.source === 'microphone') pass(700);
    },
    pause: async (ms: number) => pass(ms),
    cpu: async () => ({}),
    slowUp: async (kbit: number) => {
      const start = now;
      return async () => ({ kbit, start, end: now, up });
    },
  } as unknown as Stack;
}

test('each case is slowed and watched for the lengths it is read for', async () => {
  for (const [id, slowMs] of [['a', 60_000], ['b', 60_000], ['c', 120_000], ['d', 40_000]] as const) {
    const run = await driveCase(stack(), id, 1);
    expect([id, run.void.filter((reason) => reason.includes('planned'))]).toEqual([id, []]);
    // In c the three mutes of 700 ms come on top.
    expect([id, run.slow!.end - run.slow!.start]).toEqual([id, id === 'c' ? slowMs + 2100 : slowMs]);
    if (id === 'd') expect(run.end - run.slow!.end).toBe(45_000);
  }
});

test('case c writes when each mute was asked', async () => {
  const run = await driveCase(stack(), 'c', 1);
  expect(run.mutes).toEqual(run.commands.map((unmute) => unmute - 20_700));
  expect(run.mutes).toHaveLength(3);
});

test('a side says what ended it', async () => {
  const out = mkdtempSync(join(tmpdir(), 'mrig-slowup-test-'));
  try {
    // A folder that holds a run is refused before any container starts.
    writeFileSync(join(out, 'run.json'), '{}');
    expect(await driveSide({} as ServerRecipe, 'chrome', ['a'], out, () => {})).toContain('already holds a run');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a side says it has finished only once its stack is down', async () => {
  const out = mkdtempSync(join(tmpdir(), 'mrig-slowup-test-'));
  const written = () => JSON.parse(readFileSync(join(out, 'cases.json'), 'utf8')) as { finished?: boolean };
  try {
    writeFileSync(join(out, 'run.json'), '{}');
    const before: unknown[] = [];
    // It speaks of the failure before the last save.
    await driveSide({} as ServerRecipe, 'chrome', ['a'], out, () => before.push(written().finished));
    expect([before, written().finished]).toEqual([[false], true]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
