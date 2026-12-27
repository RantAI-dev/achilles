import { states } from '../checks.ts';
import type { Name } from '../cast.ts';
import type { Case, Look } from '../types.ts';

const PEOPLE = ['ana', 'ben', 'cleo'] as const;
const TO_ONE = 'ana sends to ben alone';
const ONLY = 'nobody but ben got it';
const COUNT = 20;
/** Letters of several bytes, and lengths up to 8 kB: a message that is cut or read wrongly shows. */
const MESSAGES = Array.from({ length: COUNT }, (_, i) => `${i} ${'mañana 会議 🎈 '.repeat(i * 20)}`);

const texts = (seen: Parameters<Look>[0], who: Name, topic: string): string[] =>
  states(seen.events, who, 'data').filter((e) => e.detail?.topic === topic).map((e) => String(e.detail?.text));

/** The same bytes, all of them, once and in order. */
const got = (who: Name, topic: string, sent: readonly string[]): Look => (seen) => {
  const came = texts(seen, who, topic);
  if (came.length === sent.length && came.every((text, i) => text === sent[i])) return [];
  const wrong = came.findIndex((text, i) => text !== sent[i]);
  return [`${who} got ${came.length} of ${sent.length} messages${wrong < 0 ? '' : `, number ${wrong + 1} is not the one that was sent`}`];
};
const nothing = (who: Name, topic: string): Look => (seen) => {
  const came = texts(seen, who, topic).length;
  return came === 0 ? [] : [`${who} got ${came}`];
};

export const data: Case = {
  name: 'data',
  says: 'Messages to all and to one person arrive whole and in order, and only where they should.',
  people: PEOPLE,
  seconds: 10,
  broken: {
    what: 'the message for ben is sent to everyone',
    fails: ONLY,
    step: TO_ONE,
    instead: ({ tell }) => tell('ana', 'sendData', { topic: 'one', text: 'for ben' }).then(() => {}),
  },
  async run({ step, enter, until, stays, tell, host }) {
    await step('three people join', () => enter(PEOPLE, []));
    await step('ana sends to all', async () => {
      for (const text of MESSAGES) await tell('ana', 'sendData', { topic: 'all', text });
    });
    for (const who of ['ben', 'cleo'] as const) await until(`${who} gets all messages in order`, who, 3000, got(who, 'all', MESSAGES));

    await step(TO_ONE, () => tell('ana', 'sendData', { topic: 'one', text: 'for ben', to: ['ben'] }).then(() => {}));
    await until('ben gets the message for him', 'ben', 2000, got('ben', 'one', ['for ben']));
    await stays(ONLY, 'cleo', 2000, (seen) => (['ana', 'cleo'] as const).flatMap((who) => nothing(who, 'one')(seen)));

    await step('the host sends to all, and to cleo alone', async () => {
      await host.sendData('for all', 'host-all');
      await host.sendData('for cleo', 'host-one', ['cleo']);
    });
    await until('the messages of the host arrive', 'cleo', 2000, (seen) => [
      ...PEOPLE.flatMap((who) => got(who, 'host-all', ['for all'])(seen)),
      ...got('cleo', 'host-one', ['for cleo'])(seen),
    ]);
    await stays('no message came a second time', 'ben', 2000, (seen) => [
      ...(['ben', 'cleo'] as const).flatMap((who) => got(who, 'all', MESSAGES)(seen)),
      ...got('ben', 'one', ['for ben'])(seen),
      ...PEOPLE.flatMap((who) => got(who, 'host-all', ['for all'])(seen)),
      ...got('cleo', 'host-one', ['for cleo'])(seen),
    ]);
    await stays('nobody but cleo got the message for her', 'ana', 2000, (seen) =>
      (['ana', 'ben'] as const).flatMap((who) => nothing(who, 'host-one')(seen)));
  },
};
