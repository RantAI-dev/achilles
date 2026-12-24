import { joinAnswerOf, reachable, signals, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';

const MUTES = 'the host mutes the microphone of ana';
const OTHERS = 'ana is in it with her tracks, and which of them is muted';
/** A listener, so that no right has the value it would have without being asked for. */
const LISTENER = { canPublish: false, canPublishData: false };
const RIGHTS = { canSubscribe: true, ...LISTENER };

/** What differs, field by field, between what was told and what it has to be. */
const differs = (told: object | undefined, wanted: object): string[] =>
  Object.entries(wanted).flatMap(([name, value]) => {
    const is = (told as Record<string, unknown> | undefined)?.[name];
    return is === value ? [] : [`${name} is ${JSON.stringify(is)}, and not ${JSON.stringify(value)}`];
  });

export const joinAnswer: Case = {
  name: 'join-answer',
  says: 'The answer to a join has all that the client library works with, with the right values.',
  people: ['ana'],
  seconds: 10,
  broken: { what: 'nobody is muted', fails: OTHERS, step: MUTES },
  async run({ step, enter, until, asks, tell, wired, host, room }) {
    await step('ana joins and sends', () => enter(['ana']));
    await asks('the server has both tracks of ana', 'ana', 5000, async () => {
      const count = (await host.people()).find(({ identity }) => identity === 'ana')?.tracks?.length ?? 0;
      return count === 2 ? [] : [`it has ${count}`];
    });
    await step(MUTES, () => host.mute('ana'));
    const { me } = await tell('ana', 'look', {});
    const sidOf = (source: string) => me.tracks.find((track) => track.source === source)?.sid;

    let interval = 0;
    await step('ben joins', async () => {
      interval = Number((await wired.join('ben', { offers: true }, LISTENER)).pingInterval);
    });
    const [listedRoom, listedBen] = await Promise.all([
      host.roomSizes().then((rooms) => rooms.find(({ name }) => name === room)),
      host.people().then((people) => people.find(({ identity }) => identity === 'ben')),
    ]);
    const answer = (look: (answer: NonNullable<ReturnType<typeof joinAnswerOf>>) => string[]): Look => (seen) => {
      const told = joinAnswerOf(seen, 'ben');
      return told ? look(told) : ['ben got no answer'];
    };
    await until('the room is the one the server lists', 'ben', 1000, answer((told) => differs(told.room, { name: room, sid: listedRoom?.sid })));
    await until('ben is in it with his own rights', 'ben', 1000, answer(({ participant }) =>
      [...differs(participant, { identity: 'ben', sid: listedBen?.sid }), ...differs(participant?.permission, RIGHTS)]));
    await until(OTHERS, 'ben', 1000, answer(({ otherParticipants: others }) => {
      const names = others.map(({ identity }: ToldPerson) => identity).join(', ');
      if (names !== 'ana') return [`the others are ${names || 'nobody'}`];
      const [ana] = others as [ToldPerson];
      const track = (source: string) => ana.tracks.find((each) => each.source === source);
      return [
        ...differs(ana, { sid: me.sid }),
        ...(ana.tracks.length === 2 ? [] : [`she has ${ana.tracks.length} tracks`]),
        ...differs(track('CAMERA'), { sid: sidOf('camera'), type: 'VIDEO', mimeType: 'video/VP8', muted: false }).map((what) => `camera: ${what}`),
        ...differs(track('MICROPHONE'), { sid: sidOf('microphone'), type: 'AUDIO', muted: true }).map((what) => `microphone: ${what}`),
      ];
    }));
    await until('the server says how often to ping, and gives longer than that', 'ben', 1000, answer(({ pingInterval, pingTimeout }) =>
      (pingInterval > 0 && pingTimeout > pingInterval ? [] : [`every ${pingInterval} s, and out after ${pingTimeout} s`])));
    await until('the server says where it can be reached', 'ben', 2000, (seen) => {
      const places = reachable(seen, 'ben');
      return places.some(({ address, port }) => address === wired.server() && port > 0) ? []
        : [`${places.map(({ address, port }) => `${address}:${port}`).join(', ') || 'no address'}, and it is at ${wired.server()}`];
    });
    await until('a ping is answered', 'ben', interval * 1000 + 2000, (seen) => (signals(seen, 'ben', 'pongResp').length > 0 ? [] : ['no answer']));
  },
};
