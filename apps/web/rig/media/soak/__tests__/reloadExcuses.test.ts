// A reload in the calm room excuses the connections of who reloads, and a missed packet or a wrong address hides nothing.
import { describe, expect, test } from 'bun:test';
import { judgeEndedByServer, parseEndedLog, type EndedLine, type EndedLogRead, type SeenLine } from '../endedByServer.ts';
import { judgeSession } from '../sessionJudge.ts';
import { judgeServerEnds, type ServerEnd } from '../serverEnds.ts';
import { createSessionLooks, type SessionLine } from '../sessions.ts';
import type { Act, RowOutcome, SoakConfig } from '../types.ts';
import { baseConfig, healthyFixture, makeEnd, T0 } from './made.ts';

const RUN = 'mrig-0a1b2c3d';
const cfg: SoakConfig = { ...baseConfig(false), runId: RUN };
const old = baseConfig(false);
const IP = '10.231.0.20';
const START = 500_000;
const END = 510_000;
const acts: Act[] = [
  { t: T0, kind: 'start', room: 'calm', detail: { ips: { calm: IP } } },
  { t: T0 + START, kind: 'calm-reload-start', room: 'calm', who: 'ana' },
  { t: T0 + END, kind: 'calm-reload-end', room: 'calm', who: 'ana' },
  { t: T0 + 800_000, kind: 'calm-leave', room: 'calm' },
  { t: T0 + 800_000, kind: 'drain-start' },
  { t: T0 + 900_000, kind: 'drain-end' },
];

const look = (who: string, sid: string): SessionLine => ({ t: T0 + 10_000, k: 'self', who, me: { sid, tracks: [] } });
const looks = [look('ana', 'PA_ana'), look('ben', 'PA_ben'), look('cleo', 'PA_cleo')];
const join = (participant: string, at: number) => ({ room: 'calm', participant, t: T0 + at });
const joins = [join('PA_ana', -3000), join('PA_ben', -3000), join('PA_cleo', -3000), join('PA_ana2', START + 3000)];

const server = (ends: ServerEnd[], sessions = looks, config = cfg) =>
  judgeServerEnds(config, acts, { ends, joinedRooms: ['calm'], joins, badLines: 0 }, { sessions });
const end = (participant: string, at = START + 1000) => makeEnd(T0 + at, 'calm', participant);

describe('Connections: a reload in the calm room', () => {
  test.each<[string, ServerEnd[], RowOutcome]>([
    ['the old session of who reloads', [end('PA_ana')], 'holds'],
    ['a session that joined during the reload', [end('PA_ana2', END)], 'holds'],
    ['the session of the one who stays', [end('PA_cleo')], 'fails'],
    ['the session of the other', [end('PA_ana'), end('PA_ben')], 'fails'],
    ['a participant nobody can name', [end('PA_who')], 'can-not-tell'],
  ])('%s', (_label, ends, want) => {
    expect(server(ends).outcome).toBe(want);
  });

  test('without the looks of who reloads, the old session can not be placed', () => {
    expect(server([end('PA_ana')], [look('cleo', 'PA_cleo')]).outcome).toBe('can-not-tell');
  });

  test('a folder without a run id excuses the room, as it did', () => {
    expect(server([end('PA_cleo'), end('PA_who')], [], old).outcome).toBe('holds');
  });

  test('the leaving and the drain excuse everybody', () => {
    expect(server([end('PA_cleo', 800_500), end('PA_who', 900_500)]).outcome).toBe('holds');
  });
});

const line = (port: number, more: Partial<EndedLine> = {}): EndedLine => ({
  kind: 'end', t: T0 + START + 1000, ip: IP, port, openedAt: T0 - 3000, websocket: true,
  by: 'server', how: 'close', code: 1000, saidItLeaves: false, clientSilentMs: 100, bytesFromClient: 10, ...more,
});
const open: SeenLine[] = [1, 2, 3].map((port) => ({ kind: 'open', t: T0 + 950_000, ip: IP, port: 100 + port, openedAt: T0 - 3000, websocket: true }));
const logOf = (ends: EndedLine[], more: Partial<EndedLogRead> = {}): EndedLogRead => ({
  ends, missed: [], notSeen: [], open, sawListening: true, listenings: [{ t: T0 - 60_000, run: RUN }],
  endedWithOver: true, overAt: T0 + 960_000, badLines: 0, ...more,
});
const ended = (ends: EndedLine[], config = cfg) => judgeEndedByServer(config, acts, logOf(ends));

describe('Ended by the server: a reload in the calm room', () => {
  const own = (port: number) => line(port, { by: 'client' });
  const worded = (port: number) => line(port, { saidItLeaves: true });

  test.each<[string, EndedLine[], RowOutcome]>([
    ['one older connection the server ends', [line(1)], 'holds'],
    ['two older ones, both ended by the client or with its word', [own(1), worded(2)], 'holds'],
    ['two older ones, one ended by the server alone', [own(1), line(2)], 'can-not-tell'],
    ['two older ones, one server end with the word unknown', [own(1), line(2, { saidItLeaves: null })], 'can-not-tell'],
    ['two older ones the server ends alone', [line(1), line(2)], 'fails'],
    ['one older and any opened during the reload', [line(1), line(2, { openedAt: T0 + START }), line(3, { openedAt: T0 + START + 500 })], 'holds'],
  ])('%s', (_label, ends, want) => {
    expect(ended(ends).row.outcome).toBe(want);
  });

  test('a folder without a run id excuses the room, as it did', () => {
    expect(ended([line(1), line(2), line(3)], old).row.outcome).toBe('holds');
  });
});

describe('a packet that was missed, and an address', () => {
  const missed = [{ kind: 'missed' as const, from: T0 + 20_000, t: T0 + 21_000, packets: 1 }];
  const plain = (ip: string) => line(9, { ip, websocket: false, by: 'client', openedAt: T0 + 10_000, t: T0 + 30_000 });

  test('a connection without upgrade that missed a packet is unclear in the calm room', () => {
    const only = (ip: string) => judgeEndedByServer(old, acts, logOf([plain(ip)], { missed, open: [] })).row;
    expect(only(IP).outcome).toBe('can-not-tell');
    expect(only(IP).detail).toContain('without upgrade in calm');
    expect(only('10.231.0.99').outcome).toBe('holds');
    expect(judgeEndedByServer(cfg, acts, logOf([plain(IP)])).row.outcome).toBe('holds');
  });

  test.each(['end', 'open', 'start-not-seen', 'end-not-seen'])('an %s line without an IPv4 address is bad and goes nowhere', (kind) => {
    const base = kind === 'end' ? line(1) : { kind, t: 1, port: 1, openedAt: 1 };
    const read = parseEndedLog(JSON.stringify({ ...base, ip: 'GET /rtc?access_token=topsecret' }));
    expect([read.badLines, read.ends, read.open, read.notSeen]).toEqual([1, [], [], []]);
    expect(parseEndedLog(JSON.stringify({ ...base, ip: '10.0.0.1' })).badLines).toBe(0);
  });
});

describe('the looks of the others', () => {
  test('are kept as their own ids', async () => {
    const lines: SessionLine[] = [];
    await createSessionLooks({
      link: { tell: (async (who: string) => ({ me: { identity: who, sid: `PA_${who}`, tracks: [] }, others: [] })) as never },
      stays: 'cleo',
      others: ['ana'],
      state: { overloadOn: false, resting: false, calmReloading: null, officeCut: null, expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0 },
      now: () => 7,
      isOver: () => false,
      write: (l) => lines.push(l),
    })();
    expect(lines.filter((l) => l.k === 'self').map((l) => [l.who, l.k === 'self' && l.me?.sid])).toEqual([['cleo', 'PA_cleo'], ['ana', 'PA_ana']]);
  });

  test('a new id of another does not touch the row of the one who stays', () => {
    const f = healthyFixture();
    const t0 = f.config.startedAt;
    const others: SessionLine[] = [1000, 7_200_000].map((at, i) => ({ t: t0 + at, k: 'self', who: 'ana', me: { sid: `PA_new${i}`, tracks: [] } }));
    const row = judgeSession(f.config, f.acts, [...others, ...f.sessions], t0 + f.config.durationMs);
    expect(row).toEqual(judgeSession(f.config, f.acts, f.sessions, t0 + f.config.durationMs));
    expect(row.outcome).toBe('holds');
  });
});
