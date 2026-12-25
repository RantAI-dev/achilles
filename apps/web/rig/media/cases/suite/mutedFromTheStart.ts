import { expected, NUMBERS, type Name } from '../cast.ts';
import { arrives, leaks, states } from '../checks.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const PUBLISH_MUTED = 'ana publishes camera and microphone muted while ben watches';
const MUTED_TO_ALL = 'ben and late joiner cleo both see ana camera and microphone as muted';
const UNMUTED_MEDIA = 'after unmuting, picture and sound arrive for ben and cleo within 5 s';
const QUICK_MUTE = 'a mute sent immediately after publishing is not lost';
const QUALITY_OK = 'ana connection quality is never poor or lost';

/** Picture and sound arrive within 5 s after unmuting. */
const ARRIVE_MS = 5000;
const CHECK_MS = 3000;
const HOLD_MS = 2000;
/** A mute that is done more than 100 ms after the publish does not test the race. */
const QUICK_MUTE_MAX_MS = 100;
const VIEWERS: readonly Name[] = ['ben', 'cleo'];
const allMedia = VIEWERS.flatMap((viewer) => expected(viewer, 'ana'));

const qualityOk: Look = ({ events }) => {
  const reports = [
    ...states(events, 'ana', 'quality'),
    ...VIEWERS.flatMap((viewer) => states(events, viewer, 'quality')),
  ].filter((e) => e.detail?.person === 'ana');
  if (reports.length === 0) return ['no connection quality event arrived for ana'];
  return reports
    .filter((e) => e.detail?.quality === 'poor' || e.detail?.quality === 'lost')
    .map((e) => `${e.who} saw ana quality ${String(e.detail?.quality)}`);
};

export const mutedFromTheStart: Case = {
  name: 'muted-from-the-start',
  says: 'Tracks published muted show as muted to everyone including late joiners (no readable strip or melody arrives), unmute delivers media in 5 s, quick mute holds, and quality stays healthy.',
  people: ['ana', ...VIEWERS],
  seconds: 25,
  broken: {
    what: 'ana publishes her camera unmuted',
    fails: MUTED_TO_ALL,
    step: PUBLISH_MUTED,
    async instead({ tell, enter }) {
      await enter(['ben'], []);
      await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana });
      await tell('ana', 'publish', { source: 'microphone', person: NUMBERS.ana, muted: true });
    },
  },
  async run({ step, enter, tell, until, stays, lasts, asks, now, note }) {
    const showsMuted = (who: Name, sources: readonly ('camera' | 'microphone')[]) => async () => {
      const view = await tell(who, 'look', {});
      const person = who === 'ana' ? view.me : view.others.find((p) => p.identity === 'ana');
      if (!person) return [`${who} does not see ana`];
      return sources.flatMap((source) => {
        const track = person.tracks.find((t) => t.source === source);
        if (!track) return [`${who} has no ${source} for ana`];
        return track.muted ? [] : [`${who} sees ana ${source} muted=${String(track.muted)}`];
      });
    };

    const noUnmuted = (sources: readonly ('camera' | 'microphone')[], since: number): Look => ({ events }) =>
      VIEWERS.flatMap((viewer) =>
        states(events, viewer, 'trackUnmuted')
          .filter((e) => e.t >= since && e.detail?.person === 'ana' && sources.includes(e.detail?.source as 'camera' | 'microphone'))
          .map((e) => `${viewer} was told ana ${String(e.detail?.source)} trackUnmuted`));

    const showsAllMuted = async () => [
      ...(await showsMuted('ana', ['camera', 'microphone'])()),
      ...(await showsMuted('ben', ['camera', 'microphone'])()),
      ...(await showsMuted('cleo', ['camera', 'microphone'])()),
    ];
    const showsCameraMuted = async () => [
      ...(await showsMuted('ana', ['camera'])()),
      ...(await showsMuted('ben', ['camera'])()),
      ...(await showsMuted('cleo', ['camera'])()),
    ];

    await step('ana joins without publishing', () => enter(['ana'], []));
    await step(PUBLISH_MUTED, async () => {
      await enter(['ben'], []);
      await Promise.all([
        tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana, muted: true }),
        tell('ana', 'publish', { source: 'microphone', person: NUMBERS.ana, muted: true }),
      ]);
    });
    await step('cleo joins later', () => enter(['cleo'], []));
    await asks(MUTED_TO_ALL, 'ben', CHECK_MS, showsAllMuted);
    const mutedSince = now();
    await lasts(MUTED_TO_ALL, 'ben', HOLD_MS, noUnmuted(['camera', 'microphone'], mutedSince));
    // A muted sender has nothing to send, so these two look at the client and the rig. The server is asked by the rest.
    await stays('no media leaks while published muted', 'ben', HOLD_MS, leaks(allMedia));
    await asks(MUTED_TO_ALL, 'ben', CHECK_MS, showsAllMuted);

    await step('ana unmutes camera and microphone', async () => {
      await Promise.all([
        tell('ana', 'mute', { source: 'camera', muted: false }),
        tell('ana', 'mute', { source: 'microphone', muted: false }),
      ]);
    });
    await until(UNMUTED_MEDIA, 'ben', ARRIVE_MS, arrives(allMedia));

    await step('ana republishes camera and mutes it within 100 ms', async () => {
      await tell('ana', 'unpublish', { source: 'camera' });
      await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana });
      const publishedAt = now();
      await tell('ana', 'mute', { source: 'camera', muted: true });
      const delayMs = now() - publishedAt;
      note(`quick mute completed ${delayMs} ms after publish`);
      if (delayMs > QUICK_MUTE_MAX_MS) {
        throw new NotTested(`quick mute took ${delayMs} ms after publish (limit ${QUICK_MUTE_MAX_MS} ms)`);
      }
    });
    await asks(QUICK_MUTE, 'ben', CHECK_MS, showsCameraMuted);
    const quickMutedSince = now();
    await lasts(QUICK_MUTE, 'ben', HOLD_MS, noUnmuted(['camera'], quickMutedSince));
    await stays('no picture leaks after the quick mute', 'ben', HOLD_MS, leaks(VIEWERS.flatMap((v) => expected(v, 'ana', ['camera']))));
    await asks(QUICK_MUTE, 'ben', CHECK_MS, showsCameraMuted);

    await until(QUALITY_OK, 'ana', 1000, qualityOk);
    await lasts(QUALITY_OK, 'ana', 3000, qualityOk);
  },
};
