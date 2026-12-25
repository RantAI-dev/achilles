import { report, states } from '../checks.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const HOLD_MS = 8000;
const ARRIVE_MS = 5000;
const MESSAGES = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5'] as const;

const FIRST_ARRIVES = 'ben receives the message sent right after join once within 5 s';
const HELD_CONNECTED = 'cleo connects after held offer is released';
const HELD_ARRIVES = 'cleo receives the reliable messages sent while her connection was held, once and in order';

const dataTexts = (events: Parameters<typeof states>[0], who: string, topic: string): string[] =>
  states(events, who, 'data')
    .filter((e) => e.detail?.topic === topic)
    .map((e) => String(e.detail?.text));

const firstOnce: Look = ({ events }) => {
  const got = dataTexts(events, 'ben', 'first');
  return got.length === 1 && got[0] === 'hello-after-join'
    ? []
    : [`ben got [${got.join(', ')}], expected [hello-after-join]`];
};

const heldInOrder: Look = ({ events }) => {
  const got = dataTexts(events, 'cleo', 'during-hold');
  return got.length === MESSAGES.length && got.every((text, i) => text === MESSAGES[i])
    ? []
    : [`cleo got [${got.join(', ')}], expected [${MESSAGES.join(', ')}]`];
};

export const firstMessage: Case = {
  name: 'first-message',
  says: 'Reliable data sent right after join arrives once in 5 s, and messages sent while a joining peer connection is held arrive once and in order.',
  people: ['ana', 'ben', 'cleo'],
  seconds: 25,
  broken: {
    what: 'the message sent right after join is dropped before ben sees it',
    fails: FIRST_ARRIVES,
    event: (e) => (e.k === 'state' && e.who === 'ben' && e.name === 'data' && e.detail?.topic === 'first' ? null : e),
  },
  async run({ step, enter, join, tell, until, lasts, waitFor, room, note }) {
    await step('ben joins without publishing', () => enter(['ben'], []));
    await step('ana joins and sends a reliable message immediately', async () => {
      await join('ana', { room });
      await tell('ana', 'sendData', { text: 'hello-after-join', topic: 'first', reliable: true });
    });
    await until(FIRST_ARRIVES, 'ben', ARRIVE_MS, firstOnce);
    await lasts(FIRST_ARRIVES, 'ben', 2000, firstOnce);

    await step('cleo joins with offer and answer held for 8 s while ana sends five reliable messages', async () => {
      const cleoJoin = join('cleo', { room }, { holdOffer: HOLD_MS });
      // Avoid an unhandled rejection if NotTested exits before awaiting cleoJoin; awaiting below still rethrows.
      cleoJoin.catch(() => {});
      if (!(await waitFor(HOLD_MS, (seen) => report(seen, 'cleo', 'held', { what: 'offer' }) !== undefined))) {
        throw new NotTested('cleo held no offer');
      }
      for (const text of MESSAGES) {
        await tell('ana', 'sendData', { text, topic: 'during-hold', reliable: true });
        await waitFor(1000, () => false);
      }
      if (await waitFor(10, (seen) => report(seen, 'cleo', 'released', { what: 'offer' }) !== undefined)) {
        throw new NotTested('held offer released before all five messages were sent');
      }
      await cleoJoin;
      if (!(await waitFor(HOLD_MS, (seen) => report(seen, 'cleo', 'released', { what: 'offer' }) !== undefined))) {
        throw new NotTested('cleo never released the held offer');
      }
      // Looked at afterwards, so that the whole time of the hold is covered.
      const duringHold = (name: string, about = {}) => waitFor(10, (seen) => {
        const event = report(seen, 'cleo', name, about);
        return event !== undefined && event.t < report(seen, 'cleo', 'released')!.t;
      });
      if (await duringHold('connected')) throw new NotTested('cleo connected before held offer was released');
      if (await duringHold('data', { topic: 'during-hold' })) throw new NotTested('cleo received data before held offer was released');
    });
    await until(HELD_CONNECTED, 'cleo', ARRIVE_MS, ({ events, start }) =>
      states(events, 'cleo', 'connected').some((e) => e.t >= start) ? [] : ['cleo never connected']);

    let received: string[] = [];
    const trackHeld: Look = (seen) => {
      received = dataTexts(seen.events, 'cleo', 'during-hold');
      return heldInOrder(seen);
    };
    await until(HELD_ARRIVES, 'cleo', ARRIVE_MS, trackHeld);
    await lasts(HELD_ARRIVES, 'cleo', 2000, trackHeld);
    note(`cleo received [${received.join(', ')}]`);
  },
};
