import { expected } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { onNewConnection, signals, type ToldPerson } from '../signals.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const LEAVES = 'cleo leaves while ben is away';
const TOLD_LEFT = 'after resume ben is told cleo left and nobody who left stays in the list';
/** After the resume the other person has to hear of the departure within 5 s. */
const TOLD_MS = 5000;
const LIST_MS = 5000;

/** Builds ben's final known participant map from his initial join and all subsequent updates. */
function knownPeople(events: Parameters<typeof states>[0], who: string): Map<string, ToldPerson> {
  const people = new Map<string, ToldPerson>();
  for (const event of states(events, who)) {
    if (event.name === 'signal.join') {
      for (const person of (event.detail?.otherParticipants ?? []) as ToldPerson[]) {
        people.set(person.identity, person);
      }
    } else if (event.name === 'signal.update') {
      for (const person of (event.detail?.participants ?? []) as ToldPerson[]) {
        if (person.state === 'DISCONNECTED') people.delete(person.identity);
        else people.set(person.identity, person);
      }
    }
  }
  return people;
}

const cleoGone: Look = ({ events }) => {
  const msgs = onNewConnection(events, 'ben');
  const reconAt = msgs.findIndex(({ name }) => name === 'signal.reconnect');
  if (reconAt < 0) return ['ben got no signal.reconnect'];
  const updates = msgs.slice(reconAt + 1)
    .filter(({ name }) => name === 'signal.update')
    .flatMap(({ detail }) => (detail?.participants ?? []) as ToldPerson[]);
  const toldDisconnected = updates.some(({ identity, state }) => identity === 'cleo' && state === 'DISCONNECTED');
  const active = knownPeople(events, 'ben');
  return [
    ...(toldDisconnected ? [] : ['ben was not told that cleo is DISCONNECTED after reconnect']),
    ...(active.has('cleo') ? ['cleo is still in ben\'s list'] : []),
  ];
};

export const leftWhileAway: Case = {
  name: 'left-while-away',
  says: 'When someone leaves while another has no signal connection, the resumed peer is told within 5 s and the list drops them.',
  people: ['ben', 'cleo'],
  seconds: 16,
  broken: {
    what: 'cleo stays in the room while ben is away',
    fails: TOLD_LEFT,
    step: LEAVES,
  },
  async run({ step, enter, join, tell, until, stays, asks, waitFor, host, room }) {
    await step('cleo joins and sends, ben joins with a WebSocket spy', async () => {
      await Promise.all([enter(['cleo']), join('ben', { room }, { spySignal: true })]);
    });
    await until('ben receives cleo so his media connection is active', 'ben', 5000, arrives(expected('ben', 'cleo')));
    await step('ben loses only the signal connection', () => tell('ben', 'holdSignal', { on: true }).then(() => {}));
    if (!(await waitFor(2000, (seen) => signals(seen, 'ben', 'closed').length > 0))) {
      throw new NotTested('ben signal socket did not close');
    }
    if (!(await waitFor(2000, ({ events, start }) =>
      states(events, 'ben', 'signalHeld').some((e) => e.t >= start)))) {
      throw new NotTested('signal hold was never in force');
    }

    await step(LEAVES, async () => {
      await tell('cleo', 'leave', {});
      let cleoLeft = false;
      const gone = await waitFor(LIST_MS, () => {
        void host.people().then((people) => {
          if (!people.some(({ identity }) => identity === 'cleo')) cleoLeft = true;
        });
        return cleoLeft;
      });
      if (!gone && (await host.people()).some(({ identity }) => identity === 'cleo')) {
        throw new Error(`cleo was still listed after ${LIST_MS} ms`);
      }
    });

    await until('verify ben stayed away while cleo left', 'ben', 1000, ({ events }) => {
      const msgs = onNewConnection(events, 'ben');
      if (msgs.some(({ name }) => name === 'signal.join')) {
        throw new NotTested('ben came back with a new join instead of a resume');
      }
      if (msgs.some(({ name }) => name === 'signal.reconnect')) {
        throw new NotTested('ben reconnected before cleo left');
      }
      return [];
    });

    await step('ben resumes', () => tell('ben', 'holdSignal', { on: false }).then(() => {}));
    await waitFor(TOLD_MS, ({ events }) => onNewConnection(events, 'ben').some(({ name }) => name === 'signal.reconnect' || name === 'signal.join'));
    await until('verify ben resumed rather than joined anew', 'ben', 1000, ({ events }) => {
      const msgs = onNewConnection(events, 'ben');
      if (msgs.some(({ name }) => name === 'signal.join')) {
        throw new NotTested('ben came back with a new join instead of a resume');
      }
      return [];
    });
    await until(TOLD_LEFT, 'ben', TOLD_MS, cleoGone);
    await stays(TOLD_LEFT, 'ben', 1000, cleoGone);
    await asks('ben room view no longer lists cleo', 'ben', 2000, async () => {
      const { others } = await tell('ben', 'look', {});
      return others.some(({ identity }) => identity === 'cleo') ? ['cleo is still in ben look().others'] : [];
    });
  },
};
