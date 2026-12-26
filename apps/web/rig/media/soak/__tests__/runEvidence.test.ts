// What a folder with a run id has to hold before a row may say that nothing happened.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENDED_BY_SERVER_ROW, ENDS_LOG, endsContainerSpec, judgeEndedByServer, parseEndedLog, type EndedLine, type EndedLogRead, type SeenLine } from '../endedByServer.ts';
import { reportFolder } from '../report.ts';
import { judgeServerEnds, parseServerEnds, type ServerEndsRead } from '../serverEnds.ts';
import type { SessionLine } from '../sessions.ts';
import type { Act } from '../types.ts';
import { baseConfig, healthyFixture, rowOf, T0 } from './made.ts';

const RUN = 'mrig-0a1b2c3d';
const cfg = { ...baseConfig(false), runId: RUN };
const IP = { calm: '10.231.0.20', office: '10.231.0.31' };
const acts: Act[] = [
  { t: T0, kind: 'start', room: 'calm', detail: { ips: { calm: IP.calm } } },
  { t: T0 + 100_000, kind: 'office-start', room: 'office-1', people: 15, detail: { ip: IP.office } },
  { t: T0 + 300_000, kind: 'office-end', room: 'office-1' },
  { t: T0 + 800_000, kind: 'calm-leave', room: 'calm' },
  { t: T0 + 800_000, kind: 'drain-start' },
  { t: T0 + 900_000, kind: 'drain-end' },
];

const sockets = (ip: string, count: number, openedAt: number, port: number): SeenLine[] =>
  Array.from({ length: count }, (_, i) => ({ kind: 'open', t: T0 + 950_000, ip, port: port + i, openedAt, websocket: true }));

const logOf = (more: Partial<EndedLogRead> = {}): EndedLogRead => ({
  ends: [],
  missed: [],
  notSeen: [],
  open: [...sockets(IP.calm, 3, T0 - 30_000, 100), ...sockets(IP.office, 15, T0 + 110_000, 200)],
  sawListening: true,
  listenings: [{ t: T0 - 60_000, run: RUN }],
  endedWithOver: true,
  overAt: T0 + 960_000,
  badLines: 0,
  ...more,
});

const ended = (read: EndedLogRead, given: Act[] = acts) => judgeEndedByServer(cfg, given, read).row;

describe('ends.log of a run with an id', () => {
  test('the recorder is started with the id of its run', () => {
    expect(endsContainerSpec('/rig/soak/ends.pl', 7880, '1-3', RUN).command).toEqual(['/ends.pl', '7880', RUN]);
  });

  test('holds with its run, its times and the connections of the plan', () => {
    expect(ended(logOf()).outcome).toBe('holds');
  });

  test.each<[string, Partial<EndedLogRead>, string]>([
    ['another run', { listenings: [{ t: T0 - 60_000, run: 'mrig-ffffffff' }] }, 'not of this run'],
    ['no run', { listenings: [{ t: T0 - 60_000 }] }, 'not of this run'],
    ['a second recorder of another run', { listenings: [{ t: T0 - 60_000, run: RUN }, { t: T0, run: 'mrig-x' }] }, 'not of this run'],
    ['listening after the start', { listenings: [{ t: T0 + 1, run: RUN }] }, 'began listening after'],
    ['over before the drain ended', { overAt: T0 + 899_999 }, 'was over before'],
  ])('can not tell with %s', (_label, more, needle) => {
    const row = ended(logOf(more));
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain(needle);
  });

  test('can not tell with too few WebSockets of the calm room or of an office, with the numbers', () => {
    const calm = sockets(IP.calm, 3, T0 - 30_000, 100);
    const office = sockets(IP.office, 15, T0 + 110_000, 200);
    const few = (open: SeenLine[]) => ended(logOf({ open }));
    expect(few([...calm.slice(1), ...office]).detail).toContain('calm 2 of 3');
    expect(few([...calm, ...office.slice(1)]).detail).toContain('office-1 14 of 15');
    expect(few([...calm, ...office.slice(1)]).outcome).toBe('can-not-tell');
    // No upgrade, before the warm-up, and after the first minute of the office do not count.
    for (const other of [{ websocket: false }, { openedAt: T0 - 300_001 }]) {
      expect(few([{ ...calm[0]!, ...other }, ...calm.slice(1), ...office]).detail).toContain('calm 2 of 3');
    }
    expect(few([...calm, { ...office[0]!, openedAt: T0 + 160_001 }, ...office.slice(1)]).detail).toContain('office-1 14 of 15');
    expect(few([]).outcome).toBe('can-not-tell');
  });

  test('counts only the first connections of the calm room, and each port once', () => {
    const office = sockets(IP.office, 15, T0 + 110_000, 200);
    const few = (open: SeenLine[]) => ended(logOf({ open }));
    const reloaded = [...sockets(IP.calm, 2, T0 - 30_000, 100), ...sockets(IP.calm, 1, T0 + 500_000, 102), ...office];
    expect(few(reloaded).outcome).toBe('can-not-tell');
    expect(few(reloaded).detail).toContain('calm 2 of 3');
    const one = sockets(IP.calm, 1, T0 - 30_000, 100)[0]!;
    expect(few([one, one, one, ...office]).detail).toContain('calm 1 of 3');
    const calm = sockets(IP.calm, 3, T0 - 30_000, 100);
    expect(few([...calm, office[1]!, ...office.slice(1)]).detail).toContain('office-1 14 of 15');
  });

  test('counts ended connections as well, and asks nothing for an office that failed to start', () => {
    const end: EndedLine = {
      kind: 'end', t: T0 + 800_500, ip: IP.calm, port: 100, openedAt: T0 - 30_000, websocket: true,
      by: 'client', how: 'close', code: 1000, saidItLeaves: true, clientSilentMs: 0, bytesFromClient: 1,
    };
    const calm = sockets(IP.calm, 2, T0 - 30_000, 101);
    expect(ended(logOf({ ends: [end], open: calm }), [...acts, { t: T0 + 101_000, kind: 'office-failed', room: 'office-1' }]).outcome).toBe('holds');
  });

  test('a server end fails the row also when connections are missing', () => {
    const end: EndedLine = {
      kind: 'end', t: T0 + 200_000, ip: IP.calm, port: 100, openedAt: T0 - 30_000, websocket: true,
      by: 'server', how: 'close', code: 1009, saidItLeaves: false, clientSilentMs: 0, bytesFromClient: 1,
    };
    expect(ended(logOf({ ends: [end], open: [] })).outcome).toBe('fails');
  });

  test('reads the run and the time of over from the lines', () => {
    const read = parseEndedLog(`{"kind":"listening","t":5,"run":"${RUN}"}\n{"kind":"over","t":9}\n`);
    expect(read.listenings).toEqual([{ t: 5, run: RUN }]);
    expect(read.overAt).toBe(9);
  });
});

const joined = (room: string, count: number, at: number, name = room) =>
  Array.from({ length: count }, (_, i) => ({ room, participant: `PA_${name}_${i}`, t: at + i }));
const serverLog = (joins: NonNullable<ServerEndsRead['joins']>): ServerEndsRead => ({ ends: [], joinedRooms: ['calm', 'office-1'], joins, badLines: 0 });
/** Each person of the calm room names the participant of their number. */
const looks: SessionLine[] = ['ana', 'ben', 'cleo'].map((who, i) => ({ t: T0 + 10_000, k: 'self', who, me: { sid: `PA_calm_${i}`, tracks: [] } }));
const connections = (joins: NonNullable<ServerEndsRead['joins']>, sessions = looks) =>
  judgeServerEnds(cfg, acts, serverLog(joins), { sessions });

describe('server.log of a run with an id', () => {
  const calm = joined('calm', 3, T0 - 4000);
  const office = joined('office-1', 15, T0 + 110_000);

  test('holds with three in the calm room and each office with its people', () => {
    expect(connections([...calm, ...office]).outcome).toBe('holds');
  });

  test.each<[string, NonNullable<ServerEndsRead['joins']>, string]>([
    ['one too few in the calm room', [...calm.slice(1), ...office], 'calm without ana'],
    ['one participant twice', [calm[0]!, calm[0]!, calm[1]!, ...office], 'calm without cleo'],
    ['three copies of one record', [calm[0]!, calm[0]!, calm[0]!, ...office], 'calm without ben, cleo'],
    ['one from before the warm-up', [{ ...calm[0]!, t: T0 - 300_001 }, ...calm.slice(1), ...office], 'calm without ana'],
    ['one who joined only after the start', [{ ...calm[0]!, t: T0 + 1 }, ...calm.slice(1), ...office], 'calm without ana'],
    ['two first ones and one from a reload', [calm[0]!, calm[1]!, { ...calm[2]!, t: T0 + 500_000 }, ...office], 'calm without cleo'],
    ['one too few in an office', [...calm, ...office.slice(1)], 'office-1 14 of 15'],
    ['a participant of an office twice', [...calm, office[1]!, ...office.slice(1)], 'office-1 14 of 15'],
    ['one later than the first minute of an office', [...calm, { ...office[0]!, t: T0 + 160_001 }, ...office.slice(1)], 'office-1 14 of 15'],
  ])('can not tell with %s', (_label, joins, needle) => {
    const row = connections(joins);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain(needle);
  });

  test('can not tell when no look of a calm person names a participant of the start', () => {
    const row = connections([...calm, ...office], looks.filter((line) => line.who !== 'ben'));
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('calm without ben');
  });

  test('can not tell when two calm people name the same participant', () => {
    const same = looks.map((line) => (line.who === 'ben' ? { ...looks[0]!, who: 'ben' } : line));
    const row = connections([...calm, ...office], same);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('calm with one participant for ana, ben');
  });

  test('keeps the time of a joined line', () => {
    const read = parseServerEnds(`{"ts":"${new Date(T0).toISOString()}","msg":"joined","participant":"PA_a","room":"calm"}`);
    expect(read.joins).toEqual([{ t: T0, room: 'calm', participant: 'PA_a' }]);
  });

  test('a folder without an id asks for none of this', () => {
    expect(judgeServerEnds(baseConfig(false), acts, serverLog([])).outcome).toBe('holds');
    const bare = logOf({ open: [], listenings: [], overAt: undefined });
    expect(judgeEndedByServer(baseConfig(false), acts, bare).row.outcome).toBe('holds');
  });
});

test('a folder with an id and no ends.log has the row, as one that can not tell', () => {
  const f = healthyFixture();
  const dir = mkdtempSync(join(tmpdir(), 'soak-no-ends-'));
  try {
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...f.config, runId: RUN }));
    writeFileSync(join(dir, 'acts.ndjson'), f.acts.map((a) => JSON.stringify(a)).join('\n'));
    writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n'));
    const { report, markdown } = reportFolder(dir);
    expect(rowOf(report, ENDED_BY_SERVER_ROW)).toMatchObject({ outcome: 'can-not-tell', detail: `logs/${ENDS_LOG} is missing` });
    expect(markdown).toContain(`logs/${ENDS_LOG} missing`);
    expect(markdown).not.toContain('## Ended connections');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
