/** Media over TCP, for people whose network lets no UDP through. */
import type { StepMark } from '../../types.ts';
import { eachOther } from '../cast.ts';
import { arrives, mixedUp, notTold } from '../checks.ts';
import { goesOver, timed } from '../media.ts';
import { NotTested, type Case, type Setup } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const SETUP: Setup = { why: 'the server is reached without UDP' };
const OVER_TCP = 'ana goes over TCP, on both ends';
const BLOCK = 'no UDP gets through between ana and the server';

const checkBlocked = ({ shaped }: StepMark) => {
  if (!shaped || shaped.up.bypassedPackets + shaped.down.bypassedPackets > 0) throw new NotTested('packets of ana went around the filter');
  if (shaped.up.droppedPackets === 0) throw new NotTested('ana did not try UDP at all');
};

export const tcpOnly: Case = {
  name: 'tcp-only',
  says: 'Who can not use UDP joins over TCP, and sees, hears and is seen and heard.',
  people: PEOPLE,
  seconds: 25,
  setup: SETUP,
  broken: { what: 'UDP is not blocked', fails: OVER_TCP, step: BLOCK, instead: () => Promise.resolve() },
  async run({ step, enter, until, stays, begin }) {
    let end: (() => Promise<StepMark>) | undefined;
    await step(BLOCK, async () => void (end = await begin('tcponly')));
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 10_000, arrives(eachOther(PEOPLE)));
    await until(OVER_TCP, 'ana', 10_000, goesOver('ana', 'tcp'));
    await stays('nobody is taken for somebody else', 'ana', 10_000, mixedUp(eachOther(PEOPLE)));
    await step('the call goes on', () => Promise.resolve());
    await until('both still see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    if (end) checkBlocked(await end());
  },
};

/** Long enough for a server that waits for UDP to come back before it gives it up, and for a browser that then starts again. */
const BACK_MS = 30_000;

export const udpDies: Case = {
  name: 'udp-dies',
  says: 'When UDP stops working in a call ana comes back over TCP, and nobody has her twice.',
  people: PEOPLE,
  seconds: 55,
  setup: SETUP,
  broken: { what: 'UDP goes on working', fails: OVER_TCP, step: BLOCK, instead: () => Promise.resolve() },
  async run({ step, enter, until, stays, asks, begin, tell, host, note }) {
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    await until('ana goes over UDP at first', 'ana', 5000, goesOver('ana', 'udp'));
    let end: (() => Promise<StepMark>) | undefined;
    await step(BLOCK, async () => void (end = await begin('tcponly')));
    await until(OVER_TCP, 'ana', BACK_MS, timed(note, 'over TCP', goesOver('ana', 'tcp')));
    await until('both see and hear each other again', 'ana', BACK_MS, timed(note, 'picture and sound', arrives(eachOther(PEOPLE))));
    await asks('ana is there once, for ben and for the server', 'ben', BACK_MS, async () => {
      const [ana, ben, listed] = await Promise.all([tell('ana', 'look', {}), tell('ben', 'look', {}), host.people()]);
      const others = ben.others.map((person) => `${person.identity} ${person.sid}`).join(', ');
      const onServer = listed.map((person) => `${person.identity} ${person.sid}`).sort().join(', ');
      return [
        ...(others === `ana ${ana.me.sid}` ? [] : [`ben has ${others || 'nobody'}, ana is ${ana.me.sid}`]),
        ...(onServer === `ana ${ana.me.sid}, ben ${ben.me.sid}` ? [] : [`the server lists ${onServer}`]),
      ];
    });
    await stays('ana kept her place', 'ana', 1000, notTold('ana', ['reconnecting', 'disconnected']));
    await step('the call goes on', () => Promise.resolve());
    await until('both still see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    if (end) checkBlocked(await end());
  },
};
