import { cpus, loadavg } from 'node:os';
import { signals, unreadable } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

/** One order makes about three signal messages for each track. With 60 tracks they stay below 200, so all of them can wait for a slow reader. */
const TRACK_COUNT = 60;
/** Enough for one look on a busy machine. */
const ONE_LOOK_MS = 1000;
const PUBLISH_MS = 45_000;
/** All requested tracks must appear in offers within 5 s (20 s when busy), stay in later offers, and take at most 10 offers. */
const OFFER_MS = 5000;
/** Long enough that a slow machine finishes, so anything still missing then is lost and not late. */
const BUSY_OFFER_MS = 20_000;
/** Three waiting programs per core; chosen as a threshold, not measured. */
const BUSY_LOAD_PER_CORE = 3;
const MAX_OFFERS = 10;
const HOLD_MS = 2000;

const SUBSCRIBE_ALL = 'ana subscribes to all published tracks in one order';
const ALL_IN_OFFERS = 'all requested tracks appear in offers within 5 s, stay in later offers, and take at most 10 offers';

interface SectionInfo {
  kind: string;
  port: number;
  direction: string;
}

const DIRECTION_LINE = /^a=(sendrecv|sendonly|recvonly|inactive)$/;

const sdpSections = (detail: Record<string, unknown> | undefined): Map<string, SectionInfo> | null => {
  if (typeof detail?.sdp !== 'string') return null;
  const lines = detail.sdp.split(/\r?\n/);
  let sessionDir: string | undefined;
  const sections = new Map<string, SectionInfo>();
  let current: { kind: string; port: number; mid?: string; dir?: string } | null = null;
  const flush = () => {
    if (current?.mid) {
      sections.set(current.mid, { kind: current.kind, port: current.port, direction: current.dir ?? sessionDir ?? 'sendrecv' });
    }
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      flush();
      const [kind = '', port = '0'] = line.slice(2).split(/\s+/);
      current = { kind, port: Number(port) };
      continue;
    }
    const dir = DIRECTION_LINE.exec(line)?.[1];
    if (!current) {
      if (dir) sessionDir = dir;
      continue;
    }
    if (dir) current.dir = dir;
    else if (line.startsWith('a=mid:')) current.mid = line.slice(6).trim();
  }
  flush();
  return sections;
};

/** Builds the `many-tracks` case with an injectable one-minute load-per-core reader. */
export function manyTracksWith(loadPerCore: () => number): Case {
  return {
    name: 'many-tracks',
    says: 'Subscribing to 60 tracks in one order delivers all of them across at most 10 offers within 5 s, with no track dropped or duplicated.',
    people: [],
    seconds: 80,
    setup: { why: 'nobody has a browser and many tracks need a sender container' },
    broken: {
      what: 'ana does not subscribe to the tracks',
      fails: ALL_IN_OFFERS,
      step: SUBSCRIBE_ALL,
    },
    async run({ step, until, lasts, waitFor, wired, host, now, note }) {
      let trackSids: string[] = [];

      await step('senders publish 60 audio tracks and ana joins without auto-subscribe', async () => {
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
            entries: Object.entries((offer.detail?.midToTrackId ?? {}) as Record<string, string>),
            sections: sdpSections(offer.detail),
          }))
          .filter(({ entries }) => entries.some(([, sid]) => requested.has(sid)));
        offerCount = offers.length;
        if (offers.length === 0) {
          return ['ana got no offer for any requested track'];
        }
        if (offers.length > MAX_OFFERS) {
          return [`ana got ${offers.length} offers with requested tracks (limit ${MAX_OFFERS})`];
        }
        const everSeen = new Set<string>();
        for (let i = 0; i < offers.length; i++) {
          const { t, entries, sections } = offers[i]!;
          const seenInOffer = new Set<string>();
          for (const [mid, sid] of entries) {
            if (seenInOffer.has(sid)) {
              return [`offer ${i + 1} lists ${sid} on multiple mids`];
            }
            seenInOffer.add(sid);
            if (!sections) return [`offer ${i + 1} has no readable sdp`];
            const section = sections.get(mid);
            if (!section) return [`offer ${i + 1} maps mid ${mid} without an a=mid line`];
            if (section.kind !== 'audio') return [`offer ${i + 1} mid ${mid} has media ${section.kind}`];
            if (section.port === 0) return [`offer ${i + 1} mid ${mid} has port 0`];
            if (section.direction !== 'sendonly' && section.direction !== 'sendrecv') {
              return [`offer ${i + 1} mid ${mid} is ${section.direction}`];
            }
          }
          for (const sid of everSeen) {
            if (!seenInOffer.has(sid)) return [`offer ${i + 1} dropped ${sid}`];
          }
          for (const sid of seenInOffer) {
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

      /** `waitFor` and what is asked here do not look at messages that nobody can read. They always fail. */
      const allReadable = () => waitFor(ONE_LOOK_MS, ({ events }) => unreadable(events).length === 0);
      const checkSenders = async () => {
        if (!(await allReadable())) return;
        const there = new Set((await host.people()).flatMap((p) => (p.tracks ?? []).map((t) => t.sid)));
        if (trackSids.some((sid) => !there.has(sid))) throw new NotTested('a sender stopped');
      };

      try {
        await until(ALL_IN_OFFERS, 'ana', OFFER_MS, allInOffers);
      } catch (error) {
        await checkSenders();
        const ratio = loadPerCore();
        const left = BUSY_OFFER_MS - (now() - stepStart);
        const doneBy = left > 0 && (await waitFor(left, (seen) => allInOffers(seen).length === 0));
        if (!doneBy) {
          await checkSenders();
          throw error;
        }
        if (!(await allReadable())) throw error;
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
