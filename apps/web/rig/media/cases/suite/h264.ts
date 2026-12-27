import type { StatsEvent } from '../../types.ts';
import { expected, NUMBERS } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { NotTested, type Case, type Look, type Seen } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const SEND = 'ana sends a camera and offers H.264 and nothing else';
const ANSWERED = 'the server answers the offer of ana';
const REFUSED = 'no answer of the server takes H.264';

const codecsOf = ({ events, start }: Seen, name: 'offers' | 'answered'): string[][] =>
  states(events, 'ana', name).filter((e) => e.t >= start).map((e) => e.detail?.codecs as string[]);

/** Without an answer there is nothing that the checks after this one could object to. */
const answers: Look = (seen) => (codecsOf(seen, 'answered').length > 0 ? [] : ['no answer came']);

const refused: Look = (seen) => codecsOf(seen, 'answered').filter((codecs) => codecs.includes('h264')).map((codecs) => `an answer takes ${codecs.join(', ')}`);

/** What ana sends and what ben receives of her camera. The server may let her send in another codec. */
const cameraRows = ({ events }: Seen) =>
  events.filter((e): e is StatsEvent => e.k === 'stats' && e.from === 'ana' && e.source === 'camera' && (e.bytes ?? 0) > 0);

const onlyVp8: Look = (seen) => {
  // The browser of ben tells of her sound from the first step on. Without that it would tell of no picture either.
  if (!seen.events.some((e) => e.k === 'stats' && e.who === 'ben' && e.from === 'ana' && (e.bytes ?? 0) > 0)) return ['the browser of ben does not tell what he receives'];
  const others = cameraRows(seen).filter(({ codec }) => codec?.toLowerCase() !== 'video/vp8');
  return others.length === 0 ? [] : [`the camera of ana goes as ${others[0]!.codec ?? 'something unknown'} at ${others[0]!.who}, ${others[0]!.bytes} bytes`];
};

export const h264: Case = {
  name: 'h264-publisher',
  says: 'In a room for VP8 and Opus a camera offered as H.264 is refused, or goes as VP8.',
  people: PEOPLE,
  seconds: 25,
  setup: { why: 'the room allows only VP8 and Opus', recipe: 'vp8-only' },
  broken: {
    what: 'an answer that takes H.264',
    fails: REFUSED,
    event: (e) => (e.k === 'state' && e.name === 'answered' ? { ...e, detail: { codecs: ['h264'] } } : e),
  },
  async run({ step, enter, until, stays, tell, waitFor, note }) {
    await step('ana sends sound, ben sends both', () => Promise.all([enter(['ana'], ['microphone']), enter(['ben'])]).then(() => {}));
    await until('they arrive', 'ben', 5000, arrives([...expected('ben', 'ana', ['microphone']), ...expected('ana', 'ben')]));
    let ended = 'the client still waits';
    await step(SEND, async () => {
      // A refused client may wait for long or try again. What it is told is not what this is about.
      void tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana, codec: 'h264', insist: true }, 60_000)
        .then(() => 'the client believes that it sends', (error: Error) => `the client says ${error.message}`).then((text) => void (ended = text));
      let offers: string[][] = [];
      await waitFor(10_000, (seen) => (offers = codecsOf(seen, 'offers')).length > 0);
      if (offers.length === 0) throw new NotTested('ana made no offer');
      if (!offers.every((codecs) => codecs.includes('h264'))) throw new NotTested(`this browser has no H.264, it offered ${offers[0]!.join(', ') || 'nothing'}`);
      note(`offered ${offers[0]!.join(', ')}`);
    });
    await until(ANSWERED, 'ana', 10_000, answers);
    await stays(REFUSED, 'ana', 10_000, refused);
    await stays('no picture of ana goes in another codec than VP8', 'ben', 10_000, onlyVp8);
    const sent = await waitFor(1, (seen) => cameraRows(seen).some(({ dir }) => dir === 'in'));
    note(`${sent ? 'the camera came as VP8' : 'no camera came'}, ${ended}`);
    await step('the call goes on', () => Promise.resolve());
    await until('the others are not disturbed', 'ben', 10_000, arrives([...expected('ben', 'ana', ['microphone']), ...expected('ana', 'ben')]));
  },
};
