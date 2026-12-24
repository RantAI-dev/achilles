import { eachOther, expected } from '../cast.ts';
import { arrives } from '../checks.ts';
import { showsAt, timed, unbroken } from '../media.ts';
import { NotTested, type Case, type Stage } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const SMALL = 180;
const FULL = 360;
const ASKED_MS = 5000;
/** Long enough to fill the queue of the link. A server that never sees that it is too slow is not waited for longer. */
const FULL_QUEUE_MS = 20_000;
/** Long enough for a server that trusts the link again slowly, one step at a time. */
const FREE_AGAIN_MS = 75_000;
const [camera] = expected('ana', 'ben', ['camera']);

const name = (height: number) => `ben arrives with ${height} lines`;
const show = ({ tell }: Stage, height: number) => tell('ana', 'show', { from: 'ben', source: 'camera', half: height === SMALL }).then(() => {});

/** A server that never gives less by itself passes. The comparison finds that one: frozen time and filled-in sound under `rate400`. */
export const layers: Case = {
  name: 'layer-changes',
  says: 'Each size ana asks for arrives, before and after her link was squeezed to 400 kbit/s, and no picture is broken.',
  people: PEOPLE,
  seconds: 120,
  broken: { what: 'ana does not ask for the small size', fails: name(SMALL), step: `change 1: ana shows ben at ${SMALL} lines`, instead: () => Promise.resolve() },
  async run(stage) {
    const { step, enter, until, stays, begin, waitFor, note } = stage;
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    await until(name(FULL), 'ana', 15_000, showsAt(camera!, FULL));
    const change = async (count: number, height: number) => {
      await step(`change ${count}: ana shows ben at ${height} lines`, () => show(stage, height));
      await until(name(height), 'ana', ASKED_MS, showsAt(camera!, height));
    };
    let count = 0;
    for (const height of [SMALL, FULL, SMALL, FULL]) await change(++count, height);
    await step('ana has 400 kbit/s, and asks for the small and for the full size', async () => {
      const end = await begin('rate400');
      const from = Date.now();
      const comes = (height: number, ms: number) => waitFor(ms, (seen) => showsAt(camera!, height)({ ...seen, end: from }).length === 0);
      // Asked before the queue is full, a change would come as on a free link.
      const gaveLess = await comes(SMALL, FULL_QUEUE_MS);
      for (const height of [SMALL, FULL]) {
        await show(stage, height);
        await waitFor(ASKED_MS, () => false);
      }
      const mark = await end();
      const dropped = mark.shaped?.down.droppedPackets ?? 0;
      if (!gaveLess && dropped === 0) throw new NotTested('the link of ana was never too slow');
      note(`squeezed for ${((mark.end - mark.start) / 1000).toFixed(0)} s, ${gaveLess ? 'the server gave the small size by itself' : 'the server kept the full size'}, ${dropped} packets dropped`);
      return mark;
    });
    await until('the size asked for on the slow link comes when it is free', 'ana', FREE_AGAIN_MS, timed(note, 'full size', showsAt(camera!, FULL)));
    for (const height of [SMALL, FULL, SMALL, FULL]) await change(++count, height);
    await stays('no picture has a broken strip', 'ana', 1000, unbroken(eachOther(PEOPLE, ['camera'])));
  },
};
