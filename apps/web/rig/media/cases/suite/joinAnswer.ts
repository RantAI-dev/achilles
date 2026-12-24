import { joinAnswerOf, reachable, signals, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';

const MUTES = 'the host mutes the microphone of ana';
const OTHERS = 'ana is in it with her tracks, and which of them is muted';
/** A listener, so that no right has the value it would have without being asked for. */
const LISTENER = { canPublish: false, canPublishData: false };
const RIGHTS = { canSubscribe: true, ...LISTENER };

const ONCE = 'the join is answered only once';
/** Long enough for a server that writes its lists every few seconds. */
const LIST_MS = 10_000;
/** A lost connection is found only some pings later, and until then nobody knows. The case waits for one ping. */
const MOST_PING_S = 10;
/** A browser makes no connection at all with an address of another kind. */
const ICE_SERVER = /^(stun|turn)s?:/;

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
  async run({ step, enter, until, stays, asks, tell, wired, host, room }) {
    await step('ana joins and sends', () => enter(['ana']));
    await asks('the server has both tracks of ana', 'ana', 5000, async () => {
      const count = (await host.people()).find(({ identity }) => identity === 'ana')?.tracks?.length ?? 0;
      return count === 2 ? [] : [`it has ${count}`];
    });
    await step(MUTES, () => host.mute('ana'));
    const { me } = await tell('ana', 'look', {});
    const sidOf = (source: string) => me.tracks.find((track) => track.source === source)?.sid;

    await step('ben joins', () => wired.join('ben', { offers: true }, LISTENER).then(() => {}));
    let roomSid: string | undefined;
    let benSid: string | undefined;
    await asks('the server lists the room, and ben in it', 'ben', LIST_MS, async () => {
      const [rooms, people] = await Promise.all([host.roomSizes(), host.people()]);
      roomSid = rooms.find(({ name }) => name === room)?.sid;
      benSid = people.find(({ identity }) => identity === 'ben')?.sid;
      return [...(roomSid ? [] : ['it does not list the room']), ...(benSid ? [] : ['it does not list ben'])];
    });
    const answer = (look: (answer: NonNullable<ReturnType<typeof joinAnswerOf>>) => string[]): Look => (seen) => {
      const told = joinAnswerOf(seen, 'ben');
      return told ? look(told) : ['ben got no answer'];
    };
    await until('the room is the one the server lists', 'ben', 1000, answer((told) => differs(told.room, { name: room, sid: roomSid })));
    await until('ben is in it with his own rights', 'ben', 1000, answer(({ participant }) =>
      [...differs(participant, { identity: 'ben', sid: benSid }), ...differs(participant?.permission, RIGHTS)]));
    await until(OTHERS, 'ben', 1000, answer(({ otherParticipants: others }) => {
      const names = others.map(({ identity }: ToldPerson) => identity).join(', ');
      if (names !== 'ana') return [`the others are ${names || 'nobody'}`];
      const [ana] = others as [ToldPerson];
      const track = (source: string) => {
        const found = ana.tracks.find((each) => each.source === source);
        // The client library reads the name of a codec in either case.
        return found && { ...found, mimeType: found.mimeType.toLowerCase() };
      };
      return [
        ...differs(ana, { sid: me.sid }),
        ...(ana.tracks.length === 2 ? [] : [`she has ${ana.tracks.length} tracks`]),
        ...differs(track('CAMERA'), { sid: sidOf('camera'), type: 'VIDEO', mimeType: 'video/vp8', muted: false }).map((what) => `camera: ${what}`),
        ...differs(track('MICROPHONE'), { sid: sidOf('microphone'), type: 'AUDIO', muted: true }).map((what) => `microphone: ${what}`),
      ];
    }));
    // With true the library waits for an offer of the server, and here the server makes none.
    await until('ben is the one who makes the offers', 'ben', 1000, answer(({ subscriberPrimary }) =>
      (subscriberPrimary ? ['subscriberPrimary is true'] : [])));
    await until('every ICE server has addresses a browser takes', 'ben', 1000, answer(({ iceServers }) =>
      iceServers.flatMap(({ urls }, i) => (urls.length > 0 && urls.every((url) => ICE_SERVER.test(url)) ? [] : [`number ${i + 1} has ${urls.join(', ') || 'none'}`]))));
    let interval = 0;
    await until('the server says how often to ping, and gives longer than that', 'ben', 1000, answer(({ pingInterval, pingTimeout }) => {
      interval = pingInterval;
      return pingInterval > 0 && pingInterval <= MOST_PING_S && pingTimeout > pingInterval ? []
        : [`every ${pingInterval} s, and out after ${pingTimeout} s, and the most is every ${MOST_PING_S} s`];
    }));
    await until('the server says where it can be reached', 'ben', 2000, (seen) => {
      const places = reachable(seen, 'ben');
      // A rule of the rig: in its closed network a server has one address. Elsewhere it may well be another one.
      return places.some(({ address, port }) => address === wired.server() && port > 0) ? []
        : [`${places.map(({ address, port }) => `${address}:${port}`).join(', ') || 'no address'}, and it is at ${wired.server()}`];
    });
    await until('a ping is answered', 'ben', interval * 1000 + 2000, (seen) => (signals(seen, 'ben', 'pongResp').length > 0 ? [] : ['no answer']));
    await stays(ONCE, 'ben', interval * 1000, (seen) => {
      const times = signals(seen, 'ben', 'join').length;
      return times === 1 ? [] : [`it was answered ${times} times`];
    });
  },
};
