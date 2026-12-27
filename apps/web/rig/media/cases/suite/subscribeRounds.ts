import { expected } from '../cast.ts';
import { arrives, notTold, states, told } from '../checks.ts';
import type { Case, Stage } from '../types.ts';

const ROUNDS = 50;
const MEASURE_AT = 10;
const RAPID_ROUNDS = 20;
const WAIT_MS = 5000;
const PICTURE_MS = 5000;
/** At most one more SDP section between round 10 and round 50. */
const MAX_SECTION_GROWTH = 1;
/** With the same sections the description changes by some hundred bytes across negotiations. */
const SAME_SECTION_BYTE_JITTER = 512;
/** One extra section carries its own media, codec, and attribute lines. */
const EXTRA_SECTION_BYTES = 2500;

const SDP_STEADY = 'SDP sections and bytes do not grow from round 10 to round 50';
const SIGNAL_STAYED = 'ben kept the signal connection through all 50 rounds';
const TRACK_END = 'after rapid rounds the end of the camera track arrives';
const PERMISSION_CHANGE = 'after rapid rounds a permission change arrives';
const UNPUBLISH = 'ana unpublishes her camera';

const countOf = (events: Parameters<typeof states>[0], eventName: 'trackUnsubscribed' | 'trackSubscribed') =>
  states(events, 'ben', eventName).filter((e) => e.detail?.from === 'ana' && e.detail?.source === 'camera').length;

async function runRounds({ tell, until, waitFor }: Stage, fromRound: number, toRound: number) {
  for (let round = fromRound; round <= toRound; round++) {
    let unsubs = 0;
    let subs = 0;
    await until(`round ${round}: read current counts`, 'ben', 1000, ({ events }) => {
      unsubs = countOf(events, 'trackUnsubscribed');
      subs = countOf(events, 'trackSubscribed');
      return [];
    });
    await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: false });
    if (!(await waitFor(WAIT_MS, ({ events }) => countOf(events, 'trackUnsubscribed') > unsubs))) {
      throw new Error(`round ${round}: trackUnsubscribed did not arrive within ${WAIT_MS} ms`);
    }
    await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true });
    if (!(await waitFor(WAIT_MS, ({ events }) => countOf(events, 'trackSubscribed') > subs))) {
      throw new Error(`round ${round}: trackSubscribed did not arrive within ${WAIT_MS} ms`);
    }
  }
}

export const subscribeRounds: Case = {
  name: 'subscribe-rounds',
  says: 'Repeated unsubscribe/subscribe rounds do not grow the SDP, keep signalling alive, and still deliver track end and permission updates.',
  people: ['ana', 'ben'],
  seconds: 45,
  broken: {
    what: 'ana never unpublishes her camera after the rapid rounds',
    fails: TRACK_END,
    step: UNPUBLISH,
  },
  async run(stage) {
    const { step, enter, tell, until, host, note } = stage;
    const camera = expected('ben', 'ana', ['camera']);

    await step('ana publishes camera, ben joins and watches', () =>
      Promise.all([enter(['ana'], ['camera']), enter(['ben'], [])]).then(() => {}));
    await until('ben sees ana camera', 'ben', PICTURE_MS, arrives(camera));

    let firstRoundStart = 0;
    await step(`rounds 1 to ${MEASURE_AT} of unsubscribe and subscribe`, async () => {
      firstRoundStart = stage.now();
      await runRounds(stage, 1, MEASURE_AT);
    });
    await until(`round ${MEASURE_AT}: picture arrives before reading SDP`, 'ben', PICTURE_MS, arrives(camera));
    const atMeasure = await tell('ben', 'describe', {});

    await step(`rounds ${MEASURE_AT + 1} to ${ROUNDS} of unsubscribe and subscribe`, () =>
      runRounds(stage, MEASURE_AT + 1, ROUNDS));
    await until(`round ${ROUNDS}: picture arrives before reading SDP`, 'ben', PICTURE_MS, arrives(camera));
    const atEnd = await tell('ben', 'describe', {});
    note(`round ${MEASURE_AT}: ${atMeasure.sections} sections, ${atMeasure.bytes} bytes; round ${ROUNDS}: ${atEnd.sections} sections, ${atEnd.bytes} bytes`);

    await until(SDP_STEADY, 'ben', 1000, () => {
      const problems: string[] = [];
      if (atMeasure.sections === 0 || atEnd.sections === 0) problems.push('no remote SDP was measured');
      const sectionGrowth = atEnd.sections - atMeasure.sections;
      const byteGrowth = atEnd.bytes - atMeasure.bytes;
      if (sectionGrowth > MAX_SECTION_GROWTH) {
        problems.push(`sections grew from ${atMeasure.sections} to ${atEnd.sections}`);
      }
      const maxByteGrowth = sectionGrowth > 0 ? sectionGrowth * EXTRA_SECTION_BYTES : SAME_SECTION_BYTE_JITTER;
      if (byteGrowth > maxByteGrowth) {
        problems.push(`bytes grew from ${atMeasure.bytes} to ${atEnd.bytes} (max +${maxByteGrowth})`);
      }
      return problems;
    });
    await until(SIGNAL_STAYED, 'ben', 1000, (seen) =>
      notTold('ben', ['reconnecting', 'signalReconnecting', 'disconnected'])({ ...seen, start: firstRoundStart }));
    await until('picture runs at the end of 50 rounds', 'ben', PICTURE_MS, arrives(camera));

    await step('20 rounds of unsubscribe and subscribe without waiting', async () => {
      for (let round = 1; round <= RAPID_ROUNDS; round++) {
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: false });
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true });
      }
    });
    await until('ben still receives ana camera after rapid rounds', 'ben', PICTURE_MS, arrives(camera));

    await step(UNPUBLISH, () => tell('ana', 'unpublish', { source: 'camera' }).then(() => {}));
    await until(TRACK_END, 'ben', WAIT_MS, told('ben', 'trackUnpublished', { person: 'ana', source: 'camera' }));

    await step('the host changes ben permissions', () =>
      host.update('ben', { permission: { canSubscribe: true, canPublish: false, canPublishData: false } }).then(() => {}));
    await until(PERMISSION_CHANGE, 'ben', WAIT_MS, told('ben', 'permissionsChanged', { person: 'ben', canPublish: false }));
  },
};
