import type { Name } from '../cast.ts';
import { eachOther, expected, NUMBERS } from '../cast.ts';
import { inShort, notCarried } from '../carried.ts';
import { arrives, mixedUp } from '../checks.ts';
import { timed } from '../media.ts';
import { NotTested, type Case, type Look, type Seen, type Stage } from '../types.ts';

const PEOPLE = ['ana', 'ben', 'cleo', 'dan', 'eli', 'fay', 'gus', 'hal', 'ida'] as const;
const JOIN = 'nine people join with camera and microphone, ana shares her screen';
const ARRIVES = 'everyone sees and hears everyone, and the screen';
const CAMERAS = eachOther(PEOPLE);
const TRACKS = [...CAMERAS, ...PEOPLE.slice(1).flatMap((viewer) => expected(viewer, 'ana', ['screen_share']))];
const SENDERS = [...PEOPLE.map((who) => ({ who, source: 'camera' as const })), { who: 'ana', source: 'screen_share' as const }];

const come = async ({ join, tell, room }: Stage, who: Name, screen: boolean) => {
  const person = NUMBERS[who];
  await join(who, { room }, { places: PEOPLE.length });
  await Promise.all((['camera', 'microphone', ...(screen ? ['screen_share' as const] : [])] as const).map((source) => tell(who, 'publish', { source, person })));
};

export const nine: Case = {
  name: 'nine-and-a-screen',
  says: 'Nine people with cameras and a shared screen all see and hear each other.',
  people: PEOPLE,
  seconds: 45,
  setup: { why: 'three browsers for nine people', browsers: [['ana'], ['ben', 'cleo', 'dan', 'eli'], ['fay', 'gus', 'hal', 'ida']] },
  broken: {
    what: 'ana does not share her screen',
    fails: ARRIVES,
    step: JOIN,
    instead: (stage) => Promise.all(PEOPLE.map((who) => come(stage, who, false))).then(() => {}),
  },
  async run(stage) {
    const { step, until, stays, cpu, note } = stage;
    await step(JOIN, () => Promise.all(PEOPLE.map((who) => come(stage, who, who === 'ana'))).then(() => {}));
    let last: Seen | undefined;
    const watched = (look: Look): Look => (seen) => look((last = seen));
    const before = await cpu();
    let failed: unknown;
    try {
      await until(ARRIVES, 'ana', 15_000, watched(timed(note, 'all of it', arrives(TRACKS))));
      await stays('nobody is taken for somebody else', 'ana', 15_000, watched(mixedUp(TRACKS)));
    } catch (error) {
      failed = error;
    }
    const { events, end, by } = last!;
    const reasons = notCarried({ events, from: end, to: by, senders: SENDERS, before, after: await cpu() });
    if (reasons.length > 0) throw new NotTested(`this machine did not carry it: ${inShort(reasons)}`);
    if (failed) throw failed;
  },
};
