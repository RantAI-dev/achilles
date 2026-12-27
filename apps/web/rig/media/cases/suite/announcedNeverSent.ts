import { expected } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { signals, type ToldPerson } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const TRACK_COUNT = 25;
/** LiveKit accepts up to 20 pending tracks and rejects extras with LIMIT_EXCEEDED. */
const PENDING_LIMIT = 20;
/** Allow time for pending track replies to arrive before checking room views. */
const WAIT_MS = 5000;
const REAL_ARRIVE_MS = 5000;

const PENDING_REPLIED = 'server caps pending tracks at 20 and rejects extras with LIMIT_EXCEEDED';
const OTHERS_SEE_NONE = 'other participants never see the 25 un-sent tracks as published';
const REAL_WORKS = 'a real camera published afterward arrives at ben within 5 s';

export const announcedNeverSent: Case = {
  name: 'announced-never-sent',
  says: 'Twenty-five announced tracks that are never sent hit the pending cap, never appear to others, and do not block real publishing.',
  people: ['ana', 'ben'],
  seconds: 20,
  broken: {
    what: 'dan hears that cleo published a track even though she never sent media',
    fails: OTHERS_SEE_NONE,
    event: (e) => {
      if (e.k === 'state' && e.who === 'dan' && e.name === 'signal.update') {
        const participants = ((e.detail?.participants ?? []) as { identity: string; tracks: unknown[] }[]).map((p) =>
          p.identity === 'cleo' ? { ...p, tracks: [{ sid: 'TR_ghost', type: 'VIDEO', source: 'CAMERA', muted: false, mimeType: 'video/VP8' }] } : p);
        return { ...e, detail: { ...e.detail, participants } };
      }
      return e;
    },
  },
  async run({ step, enter, until, wired, waitFor }) {
    const reportsAbout = (events: Parameters<typeof states>[0], identity: string): ToldPerson[] => [
      ...states(events, 'dan', 'signal.join')
        .flatMap(({ detail }) => (detail?.otherParticipants ?? []) as ToldPerson[])
        .filter((p) => p.identity === identity),
      ...states(events, 'dan', 'signal.update')
        .flatMap(({ detail }) => (detail?.participants ?? []) as ToldPerson[])
        .filter((p) => p.identity === identity),
    ];

    await step('cleo and dan join without browsers, ben joins to watch', async () => {
      await wired.join('cleo', { address: 'older' });
      await Promise.all([
        wired.join('dan', { address: 'older' }),
        enter(['ben'], []),
      ]);
    });
    if (!(await waitFor(5000, ({ events }) => reportsAbout(events, 'cleo').length > 0))) {
      throw new NotTested('dan never learned cleo joined');
    }

    await step('cleo announces 25 tracks and sends no media for any of them', async () => {
      for (let i = 1; i <= TRACK_COUNT; i++) {
        await wired.announce('cleo', `ghost-${i}`, 'video', 'camera');
      }
      await waitFor(WAIT_MS, () => false);
    });

    await until(PENDING_REPLIED, 'cleo', 1000, (seen) => {
      const published = signals(seen, 'cleo', 'trackPublished').length;
      const rejected = signals(seen, 'cleo', 'requestResponse')
        .filter((e) => e.detail?.reason === 'LIMIT_EXCEEDED').length;
      return published === PENDING_LIMIT && rejected === TRACK_COUNT - PENDING_LIMIT
        ? []
        : [`cleo got trackPublished=${published}, LIMIT_EXCEEDED=${rejected}`];
    });

    await step('ana publishes a real camera in the same room', () => enter(['ana'], ['camera']));
    await until(REAL_WORKS, 'ben', REAL_ARRIVE_MS, arrives(expected('ben', 'ana', ['camera'])));
    if (!(await waitFor(5000, ({ events }) => reportsAbout(events, 'ana').some((p) => (p.tracks ?? []).some((t) => t.source === 'CAMERA'))))) {
      throw new NotTested('dan was told nothing');
    }
    const neverPublished: Look = ({ events }) => {
      const seenTracks = reportsAbout(events, 'cleo').flatMap((p) => p.tracks ?? []);
      return seenTracks.length === 0 ? [] : [`dan saw ${seenTracks.length} track(s) for cleo`];
    };
    await until(OTHERS_SEE_NONE, 'dan', 1000, neverPublished);
  },
};
