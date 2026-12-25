import { expected } from '../cast.ts';
import { arrives, onceEach } from '../checks.ts';
import { showsAt } from '../media.ts';
import { signals } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const LOW_WIDTH = 320;
const LOW_HEIGHT = 180;
const ARRIVE_MS = 5000;
const SIZE_MS = 5000;
const SUB_WITH_SETTINGS = 'ben subscribes to ana camera with low size settings at the same moment';
const FITS_SETTINGS = 'ben receives ana camera at 180 lines';
const WIRE_ONCE = 'cleo gets ana camera once per offer after subscribing with settings';

const [camera] = expected('ben', 'ana', ['camera']);

export const subscribeWithSettings: Case = {
  name: 'subscribe-with-settings',
  says: 'Subscribing manually with initial size or layer settings delivers the track once at the requested size.',
  people: ['ana', 'ben'],
  seconds: 21,
  broken: {
    what: 'ben subscribes without sending low size settings',
    fails: FITS_SETTINGS,
    step: SUB_WITH_SETTINGS,
    instead: ({ tell }) => tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true }).then(() => {}),
  },
  async run({ step, enter, join, tell, until, lasts, wired, room }) {
    let trackSid = '';
    await step('ana publishes camera, ben and cleo join without auto-subscribe', async () => {
      await enter(['ana'], ['camera']);
      await Promise.all([
        join('ben', { room }, { autoSubscribe: false, adaptiveStream: false }),
        wired.join('cleo', { address: 'older', autoSubscribe: false }),
      ]);
      trackSid = (await tell('ana', 'look', {})).me.tracks.find((t) => t.source === 'camera')?.sid ?? '';
      if (!trackSid) throw new NotTested('ana has no camera track sid');
    });

    await step('cleo subscribes and sends low settings together without a browser', async () => {
      await Promise.all([
        wired.subscribe('cleo', [trackSid]),
        wired.settings('cleo', [trackSid], { width: LOW_WIDTH, height: LOW_HEIGHT, quality: 'LOW' }),
      ]);
    });
    const oncePerOffer: Look = (seen) => {
      const offers = signals(seen, 'cleo', 'offer');
      const counts = offers.map((offer) =>
        Object.values((offer.detail?.midToTrackId ?? {}) as Record<string, string>).filter((sid) => sid === trackSid).length);
      const duplicateAt = counts.findIndex((n) => n > 1);
      if (duplicateAt >= 0) return [`offer ${duplicateAt + 1} contains ${trackSid} ${counts[duplicateAt]} times`];
      return counts.some((n) => n >= 1) ? [] : [`cleo got no offer containing ${trackSid}`];
    };
    await until(WIRE_ONCE, 'cleo', ARRIVE_MS, oncePerOffer);
    await lasts(WIRE_ONCE, 'cleo', 2000, oncePerOffer);

    await step(SUB_WITH_SETTINGS, () =>
      tell('ben', 'subscribe', {
        from: 'ana',
        source: 'camera',
        on: true,
        settings: { width: LOW_WIDTH, height: LOW_HEIGHT, quality: 'LOW' },
      }).then(() => {}));
    await until('ben sees ana camera', 'ben', ARRIVE_MS, arrives([camera!]));
    await until(FITS_SETTINGS, 'ben', SIZE_MS, showsAt(camera!, LOW_HEIGHT));
    await lasts(FITS_SETTINGS, 'ben', 3000, showsAt(camera!, LOW_HEIGHT));
    await lasts('ben gets ana camera once', 'ben', 2000, onceEach([camera!]));
  },
};
