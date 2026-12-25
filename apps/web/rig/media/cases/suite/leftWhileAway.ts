import { expected } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { onNewConnection, signalOrder, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';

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
  const updates = onNewConnection(events, 'ben')
    .filter(({ name }) => name === 'signal.update')
    .flatMap(({ detail }) => (detail?.participants ?? []) as ToldPerson[]);
  const toldDisconnected = updates.some(({ identity, state }) => identity === 'cleo' && state === 'DISCONNECTED');
  const active = knownPeople(events, 'ben');
  return [
    ...(toldDisconnected ? [] : ['ben was not told that cleo is DISCONNECTED']),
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
  async run({ step, enter, join, tell, until, asks, host, room }) {
    await step('cleo joins and sends, ben joins with a WebSocket spy', async () => {
      await Promise.all([enter(['cleo']), join('ben', { room }, { spySignal: true })]);
    });
    await until('ben receives cleo so his media connection is active', 'ben', 5000, arrives(expected('ben', 'cleo')));
    await step('ben loses only the signal connection', () => tell('ben', 'holdSignal', { on: true }).then(() => {}));
    await until('ben signal socket closed', 'ben', 2000, (seen) =>
      signalOrder(seen, 'ben').some(({ name }) => name === 'signal.closed') ? [] : ['ben socket did not close']);
    await step(LEAVES, async () => {
      await tell('cleo', 'leave', {});
      const deadline = Date.now() + LIST_MS;
      while (Date.now() < deadline) {
        if (!(await host.people()).some(({ identity }) => identity === 'cleo')) return;
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error(`cleo was still listed after ${LIST_MS} ms`);
    });
    await step('ben resumes', () => tell('ben', 'holdSignal', { on: false }).then(() => {}));
    await until(TOLD_LEFT, 'ben', TOLD_MS, cleoGone);
    await asks('ben room view no longer lists cleo', 'ben', 2000, async () => {
      const { others } = await tell('ben', 'look', {});
      return others.some(({ identity }) => identity === 'cleo') ? ['cleo is still in ben look().others'] : [];
    });
  },
};
