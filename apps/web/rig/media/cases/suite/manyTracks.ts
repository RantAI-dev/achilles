import { signals } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const TRACK_COUNT = 200;
const PUBLISH_MS = 45_000;
/** All requested tracks must appear in the first offer within 5 s, with none added late. */
const OFFER_MS = 5000;
const HOLD_MS = 2000;

const SUBSCRIBE_ALL = 'ana subscribes to all published tracks in one order';
const ALL_IN_OFFER = 'the first offer contains all requested tracks within 5 s and none arrive late';

export const manyTracks: Case = {
  name: 'many-tracks',
  says: 'Subscribing to 200 tracks in one order delivers all of them in the first offer within 5 s, with no single track arriving late.',
  people: [],
  seconds: 60,
  setup: { why: 'nobody has a browser and many tracks need a sender container' },
  broken: {
    what: 'ana does not subscribe to the tracks',
    fails: ALL_IN_OFFER,
    step: SUBSCRIBE_ALL,
  },
  async run({ step, until, lasts, waitFor, wired, host, now, note }) {
    let trackSids: string[] = [];

    await step('senders publish 200 audio tracks and ana joins without auto-subscribe', async () => {
      await wired.senders(TRACK_COUNT);
      const deadline = now() + PUBLISH_MS;
      while (true) {
        const people = await host.people();
        trackSids = people.flatMap((p) => (p.tracks ?? []).map((t) => t.sid));
        if (trackSids.length >= TRACK_COUNT) break;
        if (now() >= deadline) {
          throw new NotTested(`only ${trackSids.length} of ${TRACK_COUNT} tracks were published within ${PUBLISH_MS / 1000} s`);
        }
        await waitFor(250, () => false);
      }
      trackSids = trackSids.slice(0, TRACK_COUNT);
      await wired.join('ana', { address: 'older', autoSubscribe: false });
    });

    await step(SUBSCRIBE_ALL, () => wired.subscribe('ana', trackSids).then(() => {}));

    const requested = new Set(trackSids);
    let firstCount = 0;
    const allInFirstOffer: Look = (seen) => {
      const offers = signals(seen, 'ana', 'offer')
        .map((offer) => Object.values((offer.detail?.midToTrackId ?? {}) as Record<string, string>))
        .filter((sids) => sids.some((sid) => requested.has(sid)));
      if (offers.length === 0) return ['ana got no offer for any requested track'];
      const first = new Set(offers[0]!);
      firstCount = trackSids.filter((sid) => first.has(sid)).length;
      if (firstCount < trackSids.length) {
        return [`first offer had ${firstCount} of ${trackSids.length} requested tracks`];
      }
      for (let i = 1; i < offers.length; i++) {
        const next = new Set(offers[i]!);
        const kept = trackSids.filter((sid) => next.has(sid)).length;
        if (kept < trackSids.length) {
          return [`offer ${i + 1} dropped ${trackSids.length - kept} of ${trackSids.length} requested tracks`];
        }
      }
      return [];
    };

    await until(ALL_IN_OFFER, 'ana', OFFER_MS, allInFirstOffer);
    await lasts(ALL_IN_OFFER, 'ana', HOLD_MS, allInFirstOffer);
    note(`first offer carried ${firstCount} of ${trackSids.length} tracks`);
  },
};
