import { expected } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { onNewConnection, signals, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';

const FIRST = 'the first message on the resumed connection is ReconnectResponse';
const CHANGES = 'the mute, metadata change and new person follow it, newest state stays last, and cleo connects once';
const RESUME = 'ben resumes his signal connection';
/** Enough time for the server to flush resume state after reconnect. */
const SYNC_MS = 5000;
const HOLD_MS = 3000;
const LIST_MS = 5000;

const isNewestAna = (person: ToldPerson): boolean => {
  const mic = person.tracks.find((track) => track.source === 'MICROPHONE');
  return mic?.muted === true && person.metadata === 'second';
};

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

  if (anaUpdates.length === 0) {
    problems.push('ana was not updated after resume');
  } else {
    const firstNewest = anaUpdates.findIndex(isNewestAna);
    if (firstNewest < 0) {
      const last = anaUpdates.at(-1)!;
      const mic = last.tracks.find((track) => track.source === 'MICROPHONE');
      if (!mic?.muted) problems.push(`ana microphone muted is ${String(mic?.muted)}, not true`);
      if (last.metadata !== 'second') problems.push(`ana metadata is ${JSON.stringify(last.metadata)}, not "second"`);
    } else if (anaUpdates.slice(firstNewest + 1).some((p) => !isNewestAna(p))) {
      problems.push('an older state of ana arrived after the newest state');
    }
  }

  if (cleoUpdates.length === 0) problems.push('cleo was not announced after resume');
  const connected = states(events, 'ben', 'participantConnected').filter((e) => e.detail?.person === 'cleo').length;
  if (connected !== 1) problems.push(`ben reported cleo as connected ${connected} times, expected 1`);
  return problems;
};

export const resumeFirstWord: Case = {
  name: 'resume-first-word',
  says: 'On signal resume, ReconnectResponse arrives first, updates from the meantime follow with the newest state last, and the new person connects once.',
  people: ['ana', 'ben'],
  seconds: 20,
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
  async run({ step, enter, join, tell, until, stays, asks, wired, host, room, note }) {
    await step('ana joins and sends, ben joins with a WebSocket spy', async () => {
      await Promise.all([enter(['ana']), join('ben', { room }, { spySignal: true })]);
    });
    await until('ben receives ana so his media connection is active', 'ben', 5000, arrives(expected('ben', 'ana')));
    await step('ben loses only the signal connection', () => tell('ben', 'holdSignal', { on: true }).then(() => {}));
    await until('ben signal socket closed', 'ben', 2000, (seen) =>
      signals(seen, 'ben', 'closed').length > 0 ? [] : ['ben socket did not close']);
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
    await stays(CHANGES, 'ben', HOLD_MS, changesFollow);
    await until('record update counts after resume', 'ben', 1000, ({ events }) => {
      const msgs = onNewConnection(events, 'ben');
      const reconAt = msgs.findIndex(({ name }) => name === 'signal.reconnect');
      const after = reconAt < 0 ? [] : msgs.slice(reconAt + 1)
        .filter(({ name }) => name === 'signal.update')
        .flatMap(({ detail }) => (detail?.participants ?? []) as ToldPerson[]);
      note(`updates after resume: ana=${after.filter((p) => p.identity === 'ana').length}, cleo=${after.filter((p) => p.identity === 'cleo').length}`);
      return [];
    });
  },
};
