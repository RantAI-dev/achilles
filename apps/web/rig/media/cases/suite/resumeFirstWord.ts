import { expected } from '../cast.ts';
import { arrives } from '../checks.ts';
import { onNewConnection, signalOrder, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';

const FIRST = 'the first message on the resumed connection is ReconnectResponse';
const CHANGES = 'the mute, metadata change and new person follow it, each once, with the newest state last';
const RESUME = 'ben resumes his signal connection';
/** Enough time for the server to flush resume state after reconnect. */
const SYNC_MS = 5000;
const LIST_MS = 5000;

const firstWord: Look = ({ events }) => {
  const msgs = onNewConnection(events, 'ben');
  if (msgs.length === 0) return ['ben got no message after resuming'];
  return msgs[0]!.name === 'signal.reconnect'
    ? []
    : [`ben got ${msgs[0]!.name} before signal.reconnect`];
};

const changesFollow: Look = ({ events }) => {
  const msgs = onNewConnection(events, 'ben');
  const reconAt = msgs.findIndex(({ name }) => name === 'signal.reconnect');
  if (reconAt < 0) return ['ben got no signal.reconnect'];
  const after = msgs.slice(reconAt + 1)
    .filter(({ name }) => name === 'signal.update')
    .flatMap(({ detail }) => (detail?.participants ?? []) as ToldPerson[]);
  const anaUpdates = after.filter(({ identity }) => identity === 'ana');
  const cleoUpdates = after.filter(({ identity }) => identity === 'cleo');
  const problems: string[] = [];
  if (anaUpdates.length === 0) problems.push('ana was not updated after resume');
  else {
    const lastAna = anaUpdates.at(-1)!;
    const mic = lastAna.tracks.find((track) => track.source === 'MICROPHONE');
    if (!mic?.muted) problems.push(`ana microphone muted is ${String(mic?.muted)}, not true`);
    if (lastAna.metadata !== 'second') problems.push(`ana metadata is ${JSON.stringify(lastAna.metadata)}, not "second"`);
    if (anaUpdates.length > 1) problems.push(`ana was updated ${anaUpdates.length} times after resume`);
  }
  if (cleoUpdates.length === 0) problems.push('cleo was not announced after resume');
  else if (cleoUpdates.length > 1) problems.push(`cleo was announced ${cleoUpdates.length} times after resume`);
  return problems;
};

export const resumeFirstWord: Case = {
  name: 'resume-first-word',
  says: 'On signal resume, ReconnectResponse arrives first and changes from the meantime follow it once each, newest state last.',
  people: ['ana', 'ben'],
  seconds: 18,
  broken: {
    what: 'an update arrives before ReconnectResponse on the resumed connection',
    fails: FIRST,
    event: (e) => {
      if (e.k === 'state' && e.who === 'ben' && e.name === 'signal.reconnect') {
        return { ...e, name: 'signal.update', detail: { participants: [] } };
      }
      return e;
    },
  },
  async run({ step, enter, join, tell, until, asks, wired, host, room }) {
    await step('ana joins and sends, ben joins with a WebSocket spy', async () => {
      await Promise.all([enter(['ana']), join('ben', { room }, { spySignal: true })]);
    });
    await until('ben receives ana so his media connection is active', 'ben', 5000, arrives(expected('ben', 'ana')));
    await step('ben loses only the signal connection', () => tell('ben', 'holdSignal', { on: true }).then(() => {}));
    await until('ben signal socket closed', 'ben', 2000, (seen) =>
      signalOrder(seen, 'ben').some(({ name }) => name === 'signal.closed') ? [] : ['ben socket did not close']);
    await step('while ben is away, ana is muted, her metadata changes, and cleo joins', async () => {
      await host.mute('ana');
      await host.update('ana', { metadata: 'first' });
      await host.update('ana', { metadata: 'second' });
      await wired.join('cleo', { address: 'older' });
    });
    await asks('the server shows the mute, newest metadata, and cleo', 'ana', LIST_MS, async () => {
      const people = await host.people();
      const ana = people.find(({ identity }) => identity === 'ana');
      const mic = ana?.tracks?.find(({ source }) => source === 'MICROPHONE' || source === 2);
      return [
        ...(mic?.muted ? [] : ['ana mic is not muted']),
        ...(ana?.metadata === 'second' ? [] : [`ana metadata is ${JSON.stringify(ana?.metadata)}`]),
        ...(people.some(({ identity }) => identity === 'cleo') ? [] : ['cleo is not listed']),
      ];
    });
    await step(RESUME, () => tell('ben', 'holdSignal', { on: false }).then(() => {}));
    await until(FIRST, 'ben', SYNC_MS, firstWord);
    await until(CHANGES, 'ben', SYNC_MS, changesFollow);
  },
};
