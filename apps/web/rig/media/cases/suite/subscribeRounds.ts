import { expected } from '../cast.ts';
import { arrives, notTold, states } from '../checks.ts';
import type { Case } from '../types.ts';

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
  async run({ step, enter, tell, until, waitFor, host, note }) {
    let atMeasure: { sections: number; bytes: number } = { sections: 0, bytes: 0 };
    let atEnd: { sections: number; bytes: number } = { sections: 0, bytes: 0 };
    const camera = expected('ben', 'ana', ['camera']);

    await step('ana publishes camera, ben joins and watches', () =>
      Promise.all([enter(['ana'], ['camera']), enter(['ben'], [])]).then(() => {}));
    await until('ben sees ana camera', 'ben', PICTURE_MS, arrives(camera));

    await step('50 rounds of unsubscribe and subscribe, waiting each round', async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        let unsubs = 0;
        let subs = 0;
        await waitFor(0, ({ events }) => {
          unsubs = states(events, 'ben', 'trackUnsubscribed').filter((e) => e.detail?.from === 'ana' && e.detail?.source === 'camera').length;
          subs = states(events, 'ben', 'trackSubscribed').filter((e) => e.detail?.from === 'ana' && e.detail?.source === 'camera').length;
          return true;
        });
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: false });
        if (!(await waitFor(WAIT_MS, ({ events }) =>
          states(events, 'ben', 'trackUnsubscribed').filter((e) => e.detail?.from === 'ana' && e.detail?.source === 'camera').length > unsubs))) {
          throw new Error(`round ${round}: trackUnsubscribed did not arrive within ${WAIT_MS} ms`);
        }
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true });
        if (!(await waitFor(WAIT_MS, ({ events }) =>
          states(events, 'ben', 'trackSubscribed').filter((e) => e.detail?.from === 'ana' && e.detail?.source === 'camera').length > subs))) {
          throw new Error(`round ${round}: trackSubscribed did not arrive within ${WAIT_MS} ms`);
        }
        if (round === MEASURE_AT) atMeasure = await tell('ben', 'describe', {});
        if (round === ROUNDS) atEnd = await tell('ben', 'describe', {});
      }
      note(`round ${MEASURE_AT}: ${atMeasure.sections} sections, ${atMeasure.bytes} bytes; round ${ROUNDS}: ${atEnd.sections} sections, ${atEnd.bytes} bytes`);
    });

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
    await until(SIGNAL_STAYED, 'ben', 1000, notTold('ben', ['reconnecting', 'signalReconnecting', 'disconnected']));
    await until('picture runs at the end of 50 rounds', 'ben', PICTURE_MS, arrives(camera));

    await step('20 rounds of unsubscribe and subscribe without waiting', async () => {
      for (let round = 1; round <= RAPID_ROUNDS; round++) {
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: false });
        await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true });
      }
    });
    await step(UNPUBLISH, () => tell('ana', 'unpublish', { source: 'camera' }).then(() => {}));
    await until(TRACK_END, 'ben', WAIT_MS, (seen) =>
      states(seen.events, 'ben', 'trackUnpublished').some((e) => e.t >= seen.start && e.detail?.person === 'ana' && e.detail?.source === 'camera')
        ? []
        : ['ben got no trackUnpublished for ana camera']);

    await step('the host changes ben permissions', () =>
      host.update('ben', { permission: { canSubscribe: true, canPublish: false, canPublishData: false } }).then(() => {}));
    await until(PERMISSION_CHANGE, 'ben', WAIT_MS, (seen) =>
      states(seen.events, 'ben', 'permissionsChanged').some((e) => e.t >= seen.start && e.detail?.person === 'ben' && e.detail?.canPublish === false)
        ? []
        : ['ben got no permissionsChanged with canPublish: false']);
  },
};
