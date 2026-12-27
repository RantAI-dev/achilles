/** Runs the pairs of a session one after the other, the two stacks of a pair at the same time. */
import { join } from 'node:path';
import type { Reason, ReasonKind } from '../metrics/validity.ts';
import type { BrowserKind, ServerRecipe } from '../types.ts';
import type { RunOne, RunResult } from './oneRun.ts';
import { unevenPauses } from './pausedSound.ts';
import type { SideName, Slot } from './schedule.ts';
import type { TimelinePart } from './timeline.ts';

/** How many void pairs of a session are run again. */
const RETRIES = 2;

export interface SideRecord {
  server: string;
  cores: string;
  /** Absent when the run could not be made. */
  result?: RunResult;
  error?: string;
}

export interface Load {
  /** Load average over one minute. */
  load: number;
  freeMemoryMb: number;
}

export interface PairRecord {
  slot: Slot;
  /** 1 for the first try of this slot. */
  attempt: number;
  sides: Record<SideName, SideRecord>;
  before: Load;
  after: Load;
  /** Why the pair does not count; empty when it does. */
  voidBecause: {
    side: SideName | 'both';
    kind: ReasonKind;
    reason: string;
    /** With uneven pauses: whose browsers paused for longer. */
    longer?: SideName;
  }[];
}

export interface Session {
  reference: ServerRecipe;
  candidate: ServerRecipe;
  browser: BrowserKind;
  timeline: readonly TimelinePart[];
  slots: readonly Slot[];
  /** Cores that each server has for itself. */
  serverCores: number;
  out: string;
}

export interface Machine {
  load(): Load;
  /** True once the session was told to stop. */
  stopped(): boolean;
}

/** Lets both sides start their steps together, and nobody wait for a side that is gone. */
function barrier() {
  let arrived = 0;
  let open = () => {};
  const opened = new Promise<void>((done) => (open = done));
  return {
    arrive: () => {
      if (++arrived === 2) open();
      return opened;
    },
    release: () => open(),
  };
}

async function runPair(session: Session, slot: Slot, attempt: number, run: RunOne, machine: Machine): Promise<PairRecord> {
  const { reference, candidate, browser, timeline, serverCores } = session;
  const recipes = { a: reference, b: slot.kind === 'noise' ? reference : candidate };
  const folder = join(session.out, `${slot.kind}-${slot.no}${attempt > 1 ? `-again${attempt - 1}` : ''}`);
  const together = barrier();
  const before = machine.load();
  const side = async (name: SideName): Promise<SideRecord> => {
    const record = { server: recipes[name].name, cores: slot.cores[name] };
    try {
      const result = await run({
        recipe: recipes[name], browser, timeline, cores: record.cores, serverCores, out: join(folder, name), ready: together.arrive,
      });
      return { ...record, result };
    } catch (error) {
      return { ...record, error: error instanceof Error ? error.message : String(error) };
    } finally {
      together.release();
    }
  };
  const order: SideName[] = slot.first === 'a' ? ['a', 'b'] : ['b', 'a'];
  const [one, two] = await Promise.all(order.map(side)) as [SideRecord, SideRecord];
  const sides = slot.first === 'a' ? { a: one, b: two } : { a: two, b: one };
  const voidBecause: PairRecord['voidBecause'] = (['a', 'b'] as const).flatMap((name) => {
    const { error, result } = sides[name];
    const reasons: Reason[] = error !== undefined ? [{ kind: 'rig', text: error }] : result!.valid ? [] : result!.reasons;
    return reasons.map(({ kind, text }) => ({ side: name, kind, reason: text }));
  });
  voidBecause.push(...unevenPauses(one.result && two.result ? sides : null));
  return { slot, attempt, sides, before, after: machine.load(), voidBecause };
}

/**
 * `save` gets every finished pair as soon as it is there. A pair that was running when the session
 * was told to stop is left out.
 */
export async function runSession(
  session: Session,
  run: RunOne,
  machine: Machine,
  save: (pairs: readonly PairRecord[]) => void,
): Promise<PairRecord[]> {
  const pairs: PairRecord[] = [];
  let retries = 0;
  for (const slot of session.slots) {
    for (let attempt = 1; !machine.stopped(); attempt++) {
      const pair = await runPair(session, slot, attempt, run, machine);
      if (machine.stopped()) break;
      pairs.push(pair);
      save(pairs);
      if (pair.voidBecause.length === 0 || retries === RETRIES) break;
      retries++;
    }
  }
  return pairs;
}
