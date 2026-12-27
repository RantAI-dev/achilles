import type { Stack } from '../stack/stack.ts';
import type { RigEvent } from '../types.ts';
import { NUMBERS, type Name } from './cast.ts';
import { hostOf } from './host.ts';
import { unreadable } from './signals.ts';
import { upTo, type Log } from './log.ts';
import type { Broken, Failure, Look, Seen, Stage, StepRecord } from './types.ts';
import { wiredOf } from './wired.ts';

/** What happened in time may be told later: sound comes once a second, and everything in batches. */
const DELIVERY_MS = 1500;
const LOOK_MS = 100;
const ASK_MS = 200;
const LAST_EVENTS = 10;

export interface Clock {
  now(): number;
  pause(ms: number): Promise<void>;
}

export class CheckFailed extends Error {
  constructor(readonly failure: Failure) {
    super(`${failure.check}: ${failure.came.join('; ')}`);
  }
}

/** The last things a person was told, without the rows that come many times a second. */
export function lastEvents(events: readonly RigEvent[], who: string, since: number): string[] {
  const at = (t: number) => `${((t - since) / 1000).toFixed(2).padStart(7)} s`;
  const rows = events.flatMap((e): { t: number; text: string }[] => {
    if (e.k === 'state' && e.who === who) {
      // What was agreed with the server fills a screen. It is in the folder.
      const detail = e.name === 'session' ? String(e.detail?.connection) : e.detail && JSON.stringify(e.detail).slice(0, 160);
      return [{ t: e.t, text: detail ? `${e.name} ${detail}` : e.name }];
    }
    return e.k === 'stall' && e.who === who ? [{ t: e.t, text: `stood still for ${e.ms} ms` }] : [];
  });
  const media = new Map<string, string>();
  for (const e of events) {
    if (e.k === 'picture' && e.viewer === who) media.set(`${e.from} ${e.source}`, `${at(e.t)}  last picture of ${e.from} ${e.source}, carries ${e.saw ?? 'nothing readable'}`);
    if (e.k === 'tone' && e.viewer === who && e.symbols.some((s) => s >= 0)) media.set(`${e.from} ${e.source}`, `${at(e.t)}  last sound of ${e.from} ${e.source}`);
  }
  return [...rows.sort((a, b) => a.t - b.t).slice(-LAST_EVENTS).map(({ t, text }) => `${at(t)}  ${text}`), ...media.values()];
}

/** The stage of one case: a room of its own in a stack that several cases share. */
export function openStage(given: { room: string; stack: Stack; log: Log; clock: Clock; broken?: Broken }) {
  const { room, stack, log, clock, broken } = given;
  const steps: StepRecord[] = [];
  const notes: string[] = [];
  const inside = new Set<Name>();
  let instead = false;
  let endStep: Awaited<ReturnType<Stack['begin']>> | undefined;

  const seenBy = (by: number): Seen => {
    const { start, end } = steps.at(-1)!;
    return { events: upTo(log.read(), by), start, end, by };
  };
  const fail = (check: string, who: string, withinMs: number | null, came: string[]): never => {
    const { name, start } = steps.at(-1) ?? { name: 'before the first step', start: clock.now() };
    throw new CheckFailed({
      step: name, check, who, withinMs, came, afterMs: clock.now() - start,
      last: lastEvents(log.read(), who, start),
    });
  };

  /** No check holds while something came that nobody can read, or a case about something else would pass over it. */
  const readable = (wrong: string[]) => [...unreadable(log.read()), ...wrong];

  /** Following a melody costs time. The machine belongs to the browsers, so most of it is left to them. */
  const rest = (looked: number) => clock.pause(Math.max(LOOK_MS, 3 * (clock.now() - looked)));

  async function holdsUntil(by: number, check: string, who: Name, ms: number, look: Look) {
    while (true) {
      const now = clock.now();
      const wrong = readable(look(seenBy(Math.min(by, now))));
      if (wrong.length > 0) fail(check, who, ms, wrong);
      if (now > by + DELIVERY_MS) return;
      await rest(now);
    }
  }

  const stage: Stage = {
    room,
    tell: stack.tell,
    async begin(name) {
      const end = await stack.begin(name);
      endStep = () => {
        endStep = undefined;
        return end();
      };
      return endStep;
    },
    hold: stack.hold,
    cpu: stack.cpu,
    pageOf: stack.pageOf,
    host: hostOf(stack.service, room),
    wired: wiredOf(stack, room),
    now: () => clock.now(),
    note: (text) => void notes.push(text),
    join(who, ...more) {
      inside.add(who as Name);
      return stack.join(who, ...more);
    },
    async step(name, action) {
      const record: StepRecord = { name, start: clock.now(), end: Infinity };
      steps.push(record);
      const replaced = broken?.step === name;
      if (replaced) instead = true;
      const mark = await (replaced ? broken.instead?.(stage) : action());
      record.end = mark?.end ?? clock.now();
      if (mark) record.mark = mark;
    },
    async enter(people, sources = ['camera', 'microphone'], into = room) {
      await Promise.all(people.map(async (who) => {
        await stage.join(who, { room: into });
        await Promise.all(sources.map((source) => stack.tell(who, 'publish', { source, person: NUMBERS[who] })));
      }));
    },
    async until(check, who, ms, look) {
      const by = steps.at(-1)!.end + ms;
      while (true) {
        const now = clock.now();
        const wrong = readable(look(seenBy(Math.min(by, now))));
        if (wrong.length === 0) return;
        if (now > by + DELIVERY_MS) fail(check, who, ms, wrong);
        await rest(now);
      }
    },
    stays: (check, who, ms, look) => holdsUntil(steps.at(-1)!.end + ms, check, who, ms, look),
    lasts: (check, who, ms, look) => holdsUntil(clock.now() + ms, check, who, ms, look),
    async asks(check, who, ms, ask) {
      const by = steps.at(-1)!.end + ms;
      while (true) {
        const wrong = readable(await ask());
        if (wrong.length === 0) return;
        if (clock.now() > by) fail(check, who, ms, wrong);
        await clock.pause(ASK_MS);
      }
    },
    async waitFor(ms, happened) {
      const until = clock.now() + ms;
      while (clock.now() < until) {
        const { start } = steps.at(-1)!;
        if (happened({ events: log.read(), start, end: clock.now(), by: clock.now() })) return true;
        await clock.pause(LOOK_MS);
      }
      return false;
    },
  };
  return {
    stage,
    steps,
    notes,
    /** The pages that were told to join. */
    inside,
    /** Frees the network when the case ended in the middle of a step. The next case shares it. */
    free: async () => void (await endStep?.()),
    /** Whether the way it is broken on purpose really happened. */
    wasBroken: () => (broken?.step === undefined || instead) && (broken?.event === undefined || log.changed() > 0),
    failureOf: (error: Error): Failure => {
      if (error instanceof CheckFailed) return error.failure;
      const { name, start } = steps.at(-1) ?? { name: 'before the first step', start: clock.now() };
      const who = [...inside].find((each) => error.message.includes(`for ${each}`)) ?? [...inside][0] ?? '';
      return { step: name, check: 'the step can be made', who, withinMs: null, came: [error.message], afterMs: clock.now() - start, last: lastEvents(log.read(), who, start) };
    },
  };
}
