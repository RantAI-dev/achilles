import type { Name } from '../cast.ts';
import { eachOther, expected, NUMBERS } from '../cast.ts';
import { inShort, notCarried } from '../carried.ts';
import { arrives, mixedUp } from '../checks.ts';
import { timed } from '../media.ts';
import { NotTested, type Case, type Look, type Seen, type Stage } from '../types.ts';

const JOIN = 'everyone joins with camera and microphone, ana shares her screen';
const ARRIVES = 'everyone sees and hears everyone, and the screen';

const come = async ({ join, tell, room }: Stage, who: Name, places: number, into = room) => {
  const person = NUMBERS[who];
  await join(who, { room: into }, { places });
  await Promise.all((['camera', 'microphone'] as const).map((source) => tell(who, 'publish', { source, person })));
  // Nobody shares a screen in the moment of joining.
  if (who === 'ana') await tell(who, 'publish', { source: 'screen_share', person });
};

/** Nine need a machine with little else to do. The same with fewer shows on any machine that the checks and the break work. */
export const withScreen = (people: readonly Name[], browsers: readonly (readonly Name[])[]): Pick<Case, 'people' | 'setup' | 'broken' | 'run'> => {
  const tracks = [...eachOther(people), ...people.slice(1).flatMap((viewer) => expected(viewer, 'ana', ['screen_share']))];
  const senders = [...people.map((who) => ({ who, source: 'camera' as const })), { who: 'ana', source: 'screen_share' as const }];
  return {
    people,
    setup: { why: `${browsers.length} browsers for ${people.length} people`, browsers },
    broken: {
      // Everyone still paints, so that the rules for a machine that is too slow have nothing to say about it.
      what: 'the last one joins another room',
      fails: ARRIVES,
      step: JOIN,
      instead: (stage) => Promise.all(people.map((who) => come(stage, who, people.length, who === people.at(-1) ? `${stage.room}-other` : stage.room))).then(() => {}),
    },
    async run(stage) {
      const { step, until, stays, cpu, note } = stage;
      await step(JOIN, () => Promise.all(people.map((who) => come(stage, who, people.length))).then(() => {}));
      let last: Seen | undefined;
      const watched = (look: Look): Look => (seen) => look((last = seen));
      const before = await cpu();
      let failed: unknown;
      try {
        await until(ARRIVES, 'ana', 15_000, watched(timed(note, 'all of it', arrives(tracks))));
        await stays('nobody is taken for somebody else', 'ana', 15_000, watched(mixedUp(tracks)));
      } catch (error) {
        failed = error;
      }
      const { events, end, by } = last!;
      const reasons = notCarried({ events, from: end, to: by, senders, before, after: await cpu() });
      if (reasons.length > 0) throw new NotTested(`this machine did not carry it: ${inShort(reasons)}`);
      if (failed) throw failed;
    },
  };
};

export const nine: Case = {
  name: 'nine-and-a-screen',
  says: 'Nine people with cameras and a shared screen all see and hear each other.',
  seconds: 45,
  ...withScreen(['ana', 'ben', 'cleo', 'dan', 'eli', 'fay', 'gus', 'hal', 'ida'], [['ana'], ['ben', 'cleo', 'dan', 'eli'], ['fay', 'gus', 'hal', 'ida']]),
};
