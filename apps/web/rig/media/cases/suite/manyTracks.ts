import { signals } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const TRACK_COUNT = 200;
const PUBLISH_MS = 45_000;
/** All requested tracks must appear in offers within 5 s, stay in later offers, and take at most 10 offers. */
const OFFER_MS = 5000;
const MAX_OFFERS = 10;
const HOLD_MS = 2000;

const SUBSCRIBE_ALL = 'ana subscribes to all published tracks in one order';
const ALL_IN_OFFERS = 'all requested tracks appear in offers within 5 s, stay in later offers, and take at most 10 offers';

export const manyTracks: Case = {
  name: 'many-tracks',
  says: 'Subscribing to 200 tracks in one order delivers all of them across at most 10 offers within 5 s, with no track dropped later.',
  people: [],
  seconds: 60,
  setup: { why: 'nobody has a browser and many tracks need a sender container' },
  broken: {
    what: 'ana does not subscribe to the tracks',
    fails: ALL_IN_OFFERS,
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
    let offerCount = 0;
    let lastTrackAt = 0;
    let stepStart = 0;
    const allInOffers: Look = (seen) => {
      stepStart = seen.start;
      const offers = signals(seen, 'ana', 'offer')
        .map((offer) => ({
          t: offer.t,
          sids: new Set(Object.values((offer.detail?.midToTrackId ?? {}) as Record<string, string>)),
        }))
        .filter(({ sids }) => [...sids].some((sid) => requested.has(sid)));
      offerCount = offers.length;
      if (offers.length === 0) return ['ana got no offer for any requested track'];
      if (offers.length > MAX_OFFERS) {
        return [`ana got ${offers.length} offers with requested tracks (limit ${MAX_OFFERS})`];
      }
      const everSeen = new Set<string>();
      for (let i = 0; i < offers.length; i++) {
        const { t, sids } = offers[i]!;
        for (const sid of everSeen) {
          if (!sids.has(sid)) return [`offer ${i + 1} dropped ${sid}`];
        }
        for (const sid of sids) {
          if (requested.has(sid) && !everSeen.has(sid)) {
            everSeen.add(sid);
            lastTrackAt = t;
          }
        }
      }
      if (everSeen.size < trackSids.length) {
        return [`offers carried ${everSeen.size} of ${trackSids.length} requested tracks`];
      }
      return [];
    };

    await until(ALL_IN_OFFERS, 'ana', OFFER_MS, allInOffers);
    await lasts(ALL_IN_OFFERS, 'ana', HOLD_MS, allInOffers);
    note(`${offerCount} offer(s), last track at ${((lastTrackAt - stepStart) / 1000).toFixed(2)} s`);
  },
};
