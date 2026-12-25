import { cpus, loadavg } from 'node:os';
import { signals } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const TRACK_COUNT = 200;
const PUBLISH_MS = 45_000;
/** All requested tracks must appear in offers within 5 s (20 s when busy), stay in later offers, and take at most 10 offers. */
const OFFER_MS = 5000;
const BUSY_OFFER_MS = 20_000;
const BUSY_LOAD_PER_CORE = 3;
const MAX_OFFERS = 10;
const HOLD_MS = 2000;

const SUBSCRIBE_ALL = 'ana subscribes to all published tracks in one order';
const ALL_IN_OFFERS = 'all requested tracks appear in offers within 5 s, stay in later offers, and take at most 10 offers';

const sdpMids = (detail: Record<string, unknown> | undefined): Set<string> | null => {
  if (Array.isArray(detail?.mids)) return new Set(detail.mids.map(String));
  if (typeof detail?.sdp !== 'string') return null;
  const mids = new Set<string>();
  for (const match of detail.sdp.matchAll(/^a=mid:(\S+)/gm)) mids.add(match[1]!);
  return mids;
};

/** Builds the `many-tracks` case with an injectable one-minute load-per-core reader. */
export function manyTracksWith(loadPerCore: () => number): Case {
  return {
    name: 'many-tracks',
    says: 'Subscribing to 200 tracks in one order delivers all of them across at most 10 offers within 5 s, with no track dropped or duplicated.',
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
      let lastProblems: string[] = [];
      const allInOffers: Look = (seen) => {
        stepStart = seen.start;
        const offers = signals(seen, 'ana', 'offer')
          .map((offer) => {
            const map = (offer.detail?.midToTrackId ?? {}) as Record<string, string>;
            return { t: offer.t, map, entries: Object.entries(map), mids: sdpMids(offer.detail) };
          })
          .filter(({ entries }) => entries.some(([, sid]) => requested.has(sid)));
        offerCount = offers.length;
        if (offers.length === 0) return (lastProblems = ['ana got no offer for any requested track']);
        if (offers.length > MAX_OFFERS) {
          return (lastProblems = [`ana got ${offers.length} offers with requested tracks (limit ${MAX_OFFERS})`]);
        }
        const everSeen = new Set<string>();
        for (let i = 0; i < offers.length; i++) {
          const { t, entries, mids } = offers[i]!;
          const seenInOffer = new Set<string>();
          for (const [mid, sid] of entries) {
            if (seenInOffer.has(sid)) {
              return (lastProblems = [`offer ${i + 1} lists ${sid} on multiple mids`]);
            }
            seenInOffer.add(sid);
            if (mids !== null && !mids.has(mid)) {
              return (lastProblems = [`offer ${i + 1} maps mid ${mid} without an a=mid line`]);
            }
          }
          for (const sid of everSeen) {
            if (!seenInOffer.has(sid)) return (lastProblems = [`offer ${i + 1} dropped ${sid}`]);
          }
          for (const sid of seenInOffer) {
            if (requested.has(sid) && !everSeen.has(sid)) {
              everSeen.add(sid);
              lastTrackAt = t;
            }
          }
        }
        if (everSeen.size < trackSids.length) {
          return (lastProblems = [`offers carried ${everSeen.size} of ${trackSids.length} requested tracks`]);
        }
        return (lastProblems = []);
      };

      const checkSenders = async () => {
        const published = (await host.people()).flatMap((p) => (p.tracks ?? []).map((t) => t.sid)).length;
        if (published < TRACK_COUNT) throw new NotTested('a sender stopped');
      };

      try {
        await until(ALL_IN_OFFERS, 'ana', OFFER_MS, allInOffers);
      } catch (error) {
        await checkSenders();
        const onlyIncomplete = lastProblems.length === 1 && lastProblems[0]!.startsWith('offers carried ');
        if (!onlyIncomplete) throw error;
        const ratio = loadPerCore();
        const doneBy = await waitFor(BUSY_OFFER_MS - OFFER_MS, (seen) => allInOffers(seen).length === 0);
        if (!doneBy) {
          await checkSenders();
          throw error;
        }
        const elapsedS = ((lastTrackAt - stepStart) / 1000).toFixed(2);
        note(`load/core ${ratio.toFixed(2)}, ${offerCount} offer(s), last track at ${elapsedS} s`);
        if (ratio > BUSY_LOAD_PER_CORE) {
          throw new NotTested(`complete after ${elapsedS} s on a busy machine`);
        }
        throw error;
      }

      try {
        await lasts(ALL_IN_OFFERS, 'ana', HOLD_MS, allInOffers);
      } catch (error) {
        await checkSenders();
        throw error;
      }
      note(`${offerCount} offer(s), last track at ${((lastTrackAt - stepStart) / 1000).toFixed(2)} s`);
    },
  };
}

export const manyTracks: Case = manyTracksWith(() => loadavg()[0]! / Math.max(1, cpus().length));
