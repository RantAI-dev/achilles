import { eachOther, expected, NUMBERS, type Expected } from '../cast.ts';
import { arrives, report } from '../checks.ts';
import { goesOn } from '../goesOn.ts';
import { aroundAnswer } from '../signals.ts';
import { NotTested, type Case, type Look, type Stage } from '../types.ts';

/** Much longer than the gap a busy machine makes, and shorter than a client waits before it gives up. */
const HELD_MS = 5000;
const OFFER = 'ana begins to send her camera and her offer waits, and cleo begins to send hers meanwhile';
const GO_ON = 'the others see and hear each other all the time';
const NEXT = 'the next negotiation of ana works';
const ARRIVE_MS = 5000;
const ANSWER_MS = 2000;
const OTHERS = ['ben', 'cleo'] as const;

const ALL = eachOther(['ana', ...OTHERS]);
const from = (sources: Parameters<typeof expected>[2]): Expected[] => OTHERS.flatMap((viewer) => expected(viewer, 'ana', sources));
/** What goes through the server while ana waits. Cleo has no camera in the beginning. */
const CALL: readonly Expected[] = [
  ...expected('cleo', 'ben'), ...expected('ben', 'cleo', ['microphone']),
  ...expected('ana', 'ben'), ...expected('ana', 'cleo', ['microphone']),
];

const send = ({ tell }: Stage, who: 'ana' | 'cleo', source: 'camera' | 'microphone', more = {}) =>
  tell(who, 'publish', { source, person: NUMBERS[who], ...more }, 40_000);

/** While something of ana waits, cleo begins to send. Then more is wanted of ana than what she asks for. */
async function whileOfferWaits(stage: Stage) {
  const held = send(stage, 'ana', 'camera', { holdOffer: HELD_MS });
  // Awaited below, after what may fail before it.
  held.catch(() => {});
  if (!(await stage.waitFor(HELD_MS, (seen) => report(seen, 'ana', 'held', { what: 'offer' }) !== undefined))) throw new NotTested('ana made no offer');
  await send(stage, 'cleo', 'camera');
  if (await stage.waitFor(1, (seen) => report(seen, 'ana', 'released') !== undefined)) throw new NotTested('cleo began too late');
  await held;
}

/** The server may replace an offer that has no answer yet. Then the last one is answered at once, and nothing was held. */
async function heldAnswerGoes({ wired, waitFor }: Stage) {
  await wired.answers('dan', true);
  let offers = 0;
  await waitFor(ANSWER_MS, ({ events }) => {
    const { before, answered } = aroundAnswer(events, 'dan');
    offers = before.length;
    return answered !== undefined;
  });
  if (offers > 1) throw new NotTested('the server made dan another offer while his answer was held');
}

const answersTheOpenOne: Look = ({ events }) => {
  const { before, answered } = aroundAnswer(events, 'dan');
  const open = before.at(-1)?.id;
  return answered !== undefined && answered === open ? [] : [`he answered ${answered ?? 'none'}, and ${open ?? 'none'} was open`];
};

export const heldNegotiation: Case = {
  name: 'held-negotiation',
  says: 'An offer, an ICE candidate or an answer that comes late stops only the person it is about, and only until it comes.',
  people: ['ana', 'ben', 'cleo'],
  seconds: 35,
  broken: {
    what: 'ben paints nothing while the offer of ana waits',
    fails: GO_ON,
    step: OFFER,
    async instead(stage) {
      await stage.tell('ben', 'fault', { kind: 'rest', ms: HELD_MS - 1000 });
      await whileOfferWaits(stage);
    },
  },
  async run(stage) {
    const { step, enter, until, stays, tell, join, waitFor, wired, room } = stage;
    await step('ben and cleo join and send, ana joins', () => Promise.all([enter(['ben']), enter(['cleo'], ['microphone']), enter(['ana'], [])]).then(() => {}));
    await until('all get what is sent', 'ana', ARRIVE_MS, arrives(CALL));

    await step(OFFER, () => whileOfferWaits(stage));
    await stays(GO_ON, 'ben', 1000, goesOn(CALL));
    await until('the camera of ana arrives, and so does that of cleo', 'ana', ARRIVE_MS, arrives([...from(['camera']), ...expected('ana', 'cleo'), ...expected('ben', 'cleo')]));
    await step('ana begins to send her microphone', () => send(stage, 'ana', 'microphone').then(() => {}));
    await until(NEXT, 'ben', ARRIVE_MS, arrives(ALL));

    await step('ana comes back, and her ICE candidates wait', async () => {
      await tell('ana', 'leave', {});
      await join('ana', { room }, { holdCandidate: HELD_MS });
      await send(stage, 'ana', 'camera');
      if (!(await waitFor(2 * HELD_MS, (seen) => report(seen, 'ana', 'released', { what: 'candidate' }) !== undefined))) throw new NotTested('ana had no candidate');
    });
    await stays(GO_ON, 'ben', 1000, goesOn(eachOther(OTHERS)));
    await until('the camera of ana arrives again', 'ben', ARRIVE_MS, arrives(from(['camera'])));
    await step('ana begins to send her microphone again', () => send(stage, 'ana', 'microphone').then(() => {}));
    await until(NEXT, 'ben', ARRIVE_MS, arrives(ALL));

    // Only on the older address the server makes offers. The answers have no media behind them.
    await step('dan joins without a browser and does not answer the server', () => wired.join('dan', { address: 'older', holdsAnswers: true }).then(() => {}));
    await until('the server made him an offer', 'dan', 2000, ({ events }) => (aroundAnswer(events, 'dan').before.length > 0 ? [] : ['it made none']));
    let track = '';
    const again = async () => {
      await tell('ana', 'unpublish', { source: 'microphone' });
      track = (await send(stage, 'ana', 'microphone')).trackId;
      // A server need not give him new tracks by itself, because he has no media.
      await wired.subscribe('dan', [track]);
    };
    /** Only an offer that comes after his answer shows that the server took it. */
    const offersIt: Look = ({ events }) => {
      const offer = aroundAnswer(events, 'dan').after.at(-1);
      return offer?.tracks.includes(track) ? [] : [`the last offer since dan answered has ${offer?.tracks.join(', ') || 'no track'}, and not ${track}`];
    };
    await step('ana sends her microphone anew, and dan still does not answer', async () => {
      await again();
      await waitFor(HELD_MS, () => false);
    });
    await stays(GO_ON, 'ben', 1000, goesOn(ALL.filter((each) => each.from !== 'ana' || each.source !== 'microphone')));
    await until('the others hear ana', 'ben', ARRIVE_MS, arrives(from(['microphone'])));
    await step('dan answers', () => heldAnswerGoes(stage));
    await until('his answer is for the offer that was open', 'dan', ANSWER_MS, answersTheOpenOne);
    await until('the server offers him the microphone of ana', 'dan', 2000, offersIt);
    await step('ana sends her microphone anew once more', again);
    await until('the next negotiation of dan works', 'dan', 2000, offersIt);
    await until('everyone sees and hears everyone in the end', 'ben', ARRIVE_MS, arrives(ALL));
  },
};
