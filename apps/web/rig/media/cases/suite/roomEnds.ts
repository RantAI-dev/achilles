import { joinAnswerOf } from '../signals.ts';
import type { Case } from '../types.ts';
import { NOBODY } from '../wired.ts';

const LEAVES = 'ana leaves the room that never had a publisher';
const ENDED_IN_WINDOW = 'the room disappears between 1 s before and 10 s after its departure time';
const LIVE_CALLS = 'GetParticipant and ListParticipants succeed for a live room';
const GONE_CALLS = 'GetParticipant and ListParticipants return LiveKit status and code for ended and unknown rooms';
/** How far from the departureTimeout of the join answer the end may be. */
const EARLY_MS = 1000;
const LATE_MS = 10_000;
/** Our product asks for 20 s; cap so the test cannot wait indefinitely. */
const MOST_STAY_S = 30;
const LIST_MS = 5000;

const codeOf = (body: unknown): string | undefined => {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

const listOf = (body: unknown): unknown[] =>
  ((body as { participants?: unknown[] } | null)?.participants ?? []);

/** Verified against LiveKit 1.14.1: GetParticipant is 404 not_found, ListParticipants is 200 empty. */
const GET_MISSING_STATUS = 404;
const GET_MISSING_CODE = 'not_found';
const LIST_MISSING_STATUS = 200;

export const roomEnds: Case = {
  name: 'room-ends',
  says: 'An empty room (including one with no publisher) ends near its departure timeout, and room queries report LiveKit status and code.',
  people: [],
  seconds: 40,
  setup: NOBODY,
  broken: {
    what: 'ana stays in the room after supposedly leaving',
    fails: ENDED_IN_WINDOW,
    step: LEAVES,
  },
  async run({ step, until, asks, wired, host, room, now, note }) {
    const liveRoom = `${room}-live`;
    const unknownRoom = `${room}-unknown`;
    let staysForMs = 0;

    await step('ana joins room without publishing, ben joins live room', async () => {
      await wired.join('ana');
      await wired.join('ben', {}, { room: liveRoom });
    });
    await until('the server reports a valid departureTimeout for room', 'ana', 2000, (seen) => {
      const seconds = joinAnswerOf(seen, 'ana')?.room?.departureTimeout ?? 0;
      staysForMs = seconds * 1000;
      return seconds > 0 && seconds <= MOST_STAY_S ? [] : [`departureTimeout is ${seconds} s`];
    });
    await asks('both rooms are listed', 'ana', LIST_MS, async () => {
      const names = new Set(await host.rooms());
      return [
        ...(names.has(room) ? [] : [`${room} is not listed`]),
        ...(names.has(liveRoom) ? [] : [`${liveRoom} is not listed`]),
      ];
    });

    let leftAt = 0;
    await step(LEAVES, async () => {
      leftAt = now();
      await wired.leave('ana');
    });
    let endedTooEarly: string | null = null;
    await asks(ENDED_IN_WINDOW, 'ana', staysForMs + LATE_MS, async () => {
      const present = (await host.rooms()).includes(room);
      const elapsed = now() - leftAt;
      if (present) return [`${room} is still listed after ${(elapsed / 1000).toFixed(1)} s`];
      if (elapsed < staysForMs - EARLY_MS) {
        endedTooEarly = `${room} ended too early: ${(elapsed / 1000).toFixed(1)} s (departure ${staysForMs / 1000} s)`;
        return [];
      }
      note(`gone after ${(elapsed / 1000).toFixed(1)} s (departure ${staysForMs / 1000} s)`);
      return [];
    });
    if (endedTooEarly !== null) {
      await until(ENDED_IN_WINDOW, 'ana', 0, () => [endedTooEarly!]);
    }

    await asks(LIVE_CALLS, 'ben', 2000, async () => {
      const admin = { roomAdmin: true, room: liveRoom } as const;
      const [one, list] = await Promise.all([
        host.ask('GetParticipant', { room: liveRoom, identity: 'ben' }, admin),
        host.ask('ListParticipants', { room: liveRoom }, admin),
      ]);
      const problems: string[] = [];
      if (one.status !== 200) problems.push(`live GetParticipant: ${one.status} ${codeOf(one.body) ?? ''}`);
      if (list.status !== 200) problems.push(`live ListParticipants: ${list.status} ${codeOf(list.body) ?? ''}`);
      else if (listOf(list.body).length !== 1) problems.push(`live ListParticipants had ${listOf(list.body).length} people`);
      return problems;
    });

    const summary: string[] = [];
    await asks(GONE_CALLS, 'ana', 2000, async () => {
      const admin = (target: string) => ({ roomAdmin: true, room: target }) as const;
      const [endedGet, endedList, unknownGet, unknownList] = await Promise.all([
        host.ask('GetParticipant', { room, identity: 'ana' }, admin(room)),
        host.ask('ListParticipants', { room }, admin(room)),
        host.ask('GetParticipant', { room: unknownRoom, identity: 'ana' }, admin(unknownRoom)),
        host.ask('ListParticipants', { room: unknownRoom }, admin(unknownRoom)),
      ]);
      summary.length = 0;
      const problems: string[] = [];
      for (const [label, answer] of [['ended GetParticipant', endedGet], ['unknown GetParticipant', unknownGet]] as const) {
        const code = codeOf(answer.body);
        summary.push(`${label}: ${answer.status} ${code ?? 'none'}`);
        if (answer.status !== GET_MISSING_STATUS || code !== GET_MISSING_CODE) {
          problems.push(`${label} returned ${answer.status} ${code ?? 'none'}, expected ${GET_MISSING_STATUS} ${GET_MISSING_CODE}`);
        }
      }
      for (const [label, answer] of [['ended ListParticipants', endedList], ['unknown ListParticipants', unknownList]] as const) {
        const count = listOf(answer.body).length;
        summary.push(`${label}: ${answer.status} (${count})`);
        if (answer.status !== LIST_MISSING_STATUS || count !== 0) {
          problems.push(`${label} returned ${answer.status} with ${count} people, expected ${LIST_MISSING_STATUS} with 0`);
        }
      }
      return problems;
    });
    for (const line of summary) note(line);
  },
};
