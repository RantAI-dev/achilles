import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import { runArgs } from '../../stack/docker.ts';
import type { DriverLink } from '../../stack/driverLink.ts';
import type { CalmWatcher } from '../calm.ts';
import type { SoakDocker } from '../docker.ts';
import { IpPool } from '../drivers.ts';
import {
  ENDED_BY_SERVER_ROW,
  ENDS_LOG,
  endsContainerSpec,
  endsCostOf,
  formatEndedSection,
  judgeEndedByServer,
  parseEndedLog,
  readEndedLogFile,
  waitForEndsListening,
  type EndedLine,
  type EndedLogRead,
  RIG_ITSELF,
} from '../endedByServer.ts';
import { judgeSoak } from '../judge.ts';
import { formatReport, reportFolder } from '../report.ts';
import { createRoomRunner } from '../rooms.ts';
import { createSampler } from '../sampler.ts';
import type { Act, RowOutcome, Sample } from '../types.ts';
import { baseConfig, healthyFixture, makeSample, MB, ownFixture, rowOf, T0 } from './made.ts';

const IP = { calm: '10.231.0.20', overload: '10.231.0.21', office: '10.231.0.31', churn: '10.231.0.50' };
const cfg = baseConfig(false);

const baseActs: Act[] = [
  { t: T0, kind: 'start', room: 'calm', detail: { ips: { calm: IP.calm, overload: IP.overload } } },
  { t: T0 + 100_000, kind: 'office-start', room: 'office-1', detail: { ip: IP.office } },
  { t: T0 + 200_000, kind: 'office-cut', room: 'office-1' },
  { t: T0 + 220_000, kind: 'office-return', room: 'office-1' },
  { t: T0 + 300_000, kind: 'office-end', room: 'office-1' },
  { t: T0 + 100_000, kind: 'churn-start', room: 'churn-1', detail: { ip: IP.churn } },
  { t: T0 + 500_000, kind: 'calm-reload-start', room: 'calm', who: 'ana' },
  { t: T0 + 510_000, kind: 'calm-reload-end', room: 'calm', who: 'ana' },
  { t: T0 + 800_000, kind: 'calm-leave', room: 'calm' },
];

const endLine = (more: Partial<EndedLine> = {}): EndedLine => ({
  kind: 'end',
  t: T0 + 150_000,
  ip: IP.calm,
  port: 40000,
  openedAt: T0 + 10_000,
  websocket: true,
  by: 'server',
  how: 'close',
  code: 1009,
  saidItLeaves: false,
  clientSilentMs: 1000,
  bytesFromClient: 2000,
  ...more,
});

const logOf = (more: Partial<EndedLogRead> = {}): EndedLogRead => ({
  ends: [],
  missed: [],
  notSeen: [],
  open: [],
  sawListening: true,
  endedWithOver: true,
  badLines: 0,
  ...more,
});

describe('ends container spec, startup, and sampler isolation', () => {
  test('ends container gets NET_RAW only, no NET_ADMIN, uid 0, 64m, 0.3 cpu, server netns', () => {
    const spec = endsContainerSpec('/rig/soak/ends.pl', 7880, '1-3');
    const args = runArgs('mrig-1', spec).join(' ');
    expect(args).toContain('--cap-drop ALL');
    expect(args).toContain('--cap-add NET_RAW');
    expect(args).not.toContain('NET_ADMIN');
    expect(args).toContain('--network container:mrig-1-server');
    expect(args).toContain('--user 0:0');
    expect(args).toContain('--memory 64m');
    expect(args).toContain('--cpus 0.3');
    expect(args).toContain('--cpuset-cpus 1-3');
    expect(args).toContain('--entrypoint perl');
  });

  test('waitForEndsListening resolves on listening line and rejects on timeout', async () => {
    let calls = 0;
    await waitForEndsListening(async () => (++calls < 2 ? '' : '{"kind":"listening","t":1}\n'), async () => {}, 1000);
    expect(calls).toBe(2);
    await expect(waitForEndsListening(async () => '', async () => {}, 0)).rejects.toThrow('did not start');
  });

  test('rooms records client IPs and writes endsDied rig-fault unless expected', async () => {
    const acts: Act[] = [];
    const docker = {
      startCapped: async () => {},
      stop: async () => {},
      kill: async () => {},
      rm: async () => {},
      disconnect: async () => {},
      connect: async () => {},
      restart: async () => {},
      tailLogs: async () => '',
    } as unknown as SoakDocker;
    const runner = createRoomRunner({
      t0: T0,
      now: () => T0,
      prefix: '10.231.0',
      serverIp: '10.231.0.10',
      keys: { key: 'rig', secret: 's' },
      docker,
      link: {} as DriverLink,
      ips: new IpPool('10.231.0'),
      overload: { people: 7, start: async () => {}, stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }) },
      state: { overloadOn: false, resting: false, calmReloading: null, officeCut: null, expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0 },
      schedule: () => {},
      writeAct: (a) => acts.push({ t: T0, ...a }),
      joinCalm: async () => {},
      saidAt: () => -Infinity,
      isDraining: () => false,
    });
    await runner.runChurn({ group: 'churn-1', room: 'churn-1', startMs: 0, endMs: 30_000, mode: 'leave', returns: false, returnAfterMs: 0, videoPubs: 1, audioPubs: 1, subs: 1 });
    await runner.runOffice({ hour: 1, room: 'office-1', joinMs: 0, cutMs: 15_000, returns: true, returnAfterMs: 12_000, endMs: 72_000, size: 15 });
    expect(acts.find((a) => a.kind === 'churn-start')?.detail?.ip).toBe('10.231.0.50');
    expect(acts.find((a) => a.kind === 'office-start')?.detail?.ip).toBe('10.231.0.31');
    await runner.onContainerDied('ends');
    expect(acts.find((a) => a.kind === 'rig-fault')?.detail?.endsDied).toBe(true);
    const count = acts.length;
    runner.expectExit('ends');
    await runner.onContainerDied('ends');
    expect(acts.length).toBe(count);
  });

  test('server memory comes from server container alone even when recorder reports huge memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-ends-mem-'));
    try {
      const docker = {
        tailLogs: async () => '',
        readOpenFiles: async () => 20,
        listParts: async () => ['server', 'ends'],
        readContainerMetrics: async (part: string) => ({
          pid: part === 'server' ? 10 : 20,
          running: true,
          restarts: 0,
          memoryBytes: part === 'server' ? 50 * MB : 900 * MB,
          fileCacheBytes: 0,
          workingSetBytes: part === 'server' ? 50 * MB : 900 * MB,
          cpuMs: part === 'server' ? 1000 : 250,
          cpuPeriods: 100,
          cpuThrottled: 0,
          threads: 4,
        }),
      } as unknown as SoakDocker;
      const sample = await createSampler({
        outDir: dir,
        docker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher,
        getState: () => ({ overloadOn: false, resting: false, calmReloading: null, officeCut: null, expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0 }),
      })();
      expect(sample.server.workingSetBytes).toBe(50 * MB);
      expect(sample.endsMemoryBytes).toBe(900 * MB);
      expect(sample.endsCpuMs).toBe(250);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('endedByServer reader and field allowlist', () => {
  test('source declares no secret field names in ALLOWED_KEYS and refuses unknown kinds and extra fields', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'endedByServer.ts'), 'utf8');
    const block = /const ALLOWED_KEYS:[^=]*=\s*\{([\s\S]*?)\};/.exec(src)?.[1] ?? '';
    for (const forbidden of ['token', 'url', 'path', 'query', 'header', 'payload', 'cookie', 'authorization']) {
      expect(block.toLowerCase()).not.toContain(forbidden);
    }
    const made = [
      '2026-12-26T00:00:00Z {"kind":"listening","t":1}',
      '{"kind":"listening","t":1,"url":"/rtc?access_token=topsecret"}',
      '{"kind":"mystery","t":2}',
      JSON.stringify({ ...endLine(), token: 'topsecret' }),
      JSON.stringify({ kind: 'missed', from: 1, t: 2, packets: 5 }),
      JSON.stringify({ kind: 'start-not-seen', t: 3, ip: IP.calm, port: 1, openedAt: null }),
      JSON.stringify({ kind: 'end-not-seen', t: 4, ip: IP.office, port: 2, openedAt: 1 }),
      JSON.stringify({ kind: 'open', t: 5, ip: IP.calm, port: 3, openedAt: 2 }),
      '{"kind":"over","t":6}',
    ].join('\n');
    const parsed = parseEndedLog(made);
    expect(parsed.badLines).toBe(3);
    expect(parsed.missed).toHaveLength(1);
    expect(parsed.notSeen).toHaveLength(2);
    expect(parsed.open).toHaveLength(1);
    expect(parsed.sawListening).toBe(true);
    expect(parsed.endedWithOver).toBe(true);
    const res = judgeEndedByServer(cfg, baseActs, parsed);
    expect(res.row.outcome).toBe('can-not-tell');
    expect(res.row.detail).toContain('unreadable or disallowed');
    expect(res.row.detail).not.toContain('topsecret');

    expect(parseEndedLog('{"kind":"listening","t":1}\n').endedWithOver).toBe(false);
    expect(parseEndedLog('{"kind":"listening","t":1}\n{"kind":"over","t":2}\n{"kind":"open","t":3,"ip":"10.0.0.1","port":1,"openedAt":1}\n').endedWithOver).toBe(false);
  });

  test('missing file returns undefined and unreadable path returns unreadable flag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-ends-file-'));
    try {
      expect(readEndedLogFile(join(dir, 'nope.log'))).toBeUndefined();
      expect(readEndedLogFile(dir)?.unreadable).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ended by the server row and table', () => {
  test.each<[string, Partial<EndedLine>, RowOutcome]>([
    ['calm server end outside window while active -> fails', { ip: IP.calm, t: T0 + 150_000, saidItLeaves: false, clientSilentMs: 1000 }, 'fails'],
    ['calm server end outside window after >15 s silence -> fails', { ip: IP.calm, t: T0 + 150_000, saidItLeaves: false, clientSilentMs: 20_000 }, 'fails'],
    ['calm server end inside reload window -> holds', { ip: IP.calm, t: T0 + 505_000, saidItLeaves: false }, 'holds'],
    ['calm server end with saidItLeaves true -> holds', { ip: IP.calm, t: T0 + 150_000, saidItLeaves: true }, 'holds'],
    ['calm client end outside window -> holds', { ip: IP.calm, t: T0 + 150_000, by: 'client', saidItLeaves: false }, 'holds'],
    ['calm server end with saidItLeaves null -> can-not-tell', { ip: IP.calm, t: T0 + 150_000, saidItLeaves: null }, 'can-not-tell'],
    ['office server end outside window -> fails', { ip: IP.office, t: T0 + 150_000, saidItLeaves: false }, 'fails'],
    ['office server end inside cut window -> holds', { ip: IP.office, t: T0 + 210_000, saidItLeaves: false }, 'holds'],
    ['overload server end while active -> holds', { ip: IP.overload, t: T0 + 150_000, saidItLeaves: false }, 'holds'],
    ['churn server end while active -> holds', { ip: IP.churn, t: T0 + 150_000, saidItLeaves: false }, 'holds'],
    ['non-websocket end ignored -> holds', { ip: '10.231.0.99', websocket: false, t: T0 + 150_000, saidItLeaves: false }, 'holds'],
  ])('case: %s', (_label, patch, want) => {
    const res = judgeEndedByServer(cfg, baseActs, logOf({ ends: [endLine(patch)] }));
    expect(res.row.outcome).toBe(want);
  });

  test('buckets partition every connection once, split stayed by code, and missed/not-seen/open are handled', () => {
    const ends = [
      endLine({ ip: IP.overload, by: 'client', port: 1 }),
      endLine({ ip: IP.overload, by: 'server', saidItLeaves: true, port: 2 }),
      endLine({ ip: IP.overload, by: 'server', saidItLeaves: false, code: 1009, clientSilentMs: 1000, port: 3 }),
      endLine({ ip: IP.overload, by: 'server', saidItLeaves: false, code: 1006, clientSilentMs: 1000, port: 4 }),
      endLine({ ip: IP.overload, by: 'server', saidItLeaves: false, clientSilentMs: 16_000, port: 5 }),
      endLine({ ip: IP.overload, by: 'server', saidItLeaves: null, port: 6 }),
      endLine({ ip: IP.overload, by: 'client', openedAt: T0 + 600_000, t: T0 + 605_000, port: 7 }),
    ];
    const read = logOf({
      ends,
      missed: [{ kind: 'missed', from: T0 + 601_000, t: T0 + 602_000, packets: 12 }],
      notSeen: [{ kind: 'start-not-seen', t: T0 + 610_000, ip: IP.overload, port: 8, openedAt: null }],
      open: [{ kind: 'open', t: T0 + 900_000, ip: IP.calm, port: 9, openedAt: T0 + 700_000 }],
    });
    const res = judgeEndedByServer(cfg, baseActs, read);
    expect(res.row.outcome).toBe('holds');
    expect(res.summary.byKind.overload).toEqual({
      byClient: 1, afterLeave: 1, stayed: 2, stayedByCode: { '1006': 1, '1009': 1 }, afterSilence: 1, unknown: 2, notSeen: 1, open: 0,
    });
    expect(res.summary.byKind.calm.open).toBe(1);
    const md = formatEndedSection(res.summary).join('\n');
    expect(md).toContain('## Ended connections');
    expect(md).toContain('2 (1006:1, 1009:1)');
    expect(md).toContain('Missed intervals: 1 (12 packets)');
  });

  test.each<[string, Act[], EndedLogRead, string]>([
    ['unreadable log', baseActs, logOf({ unreadable: true }), 'could not be read'],
    ['recorder died act', [...baseActs, { t: T0 + 50_000, kind: 'rig-fault', detail: { reason: 'container ends exited unexpectedly', endsDied: true } }], logOf(), 'died'],
    ['missing listening', baseActs, logOf({ sawListening: false }), 'listening'],
    ['missing over', baseActs, logOf({ endedWithOver: false }), 'over'],
    ['clock step > 1 s', [...baseActs, { t: T0 + 50_000, kind: 'clock-step', detail: { deltaMs: 1200 } }], logOf(), 'clock'],
    ['unknown IP address', baseActs, logOf({ ends: [endLine({ ip: '10.231.0.250' })] }), '10.231.0.250'],
    ['missed in calm room', baseActs, logOf({ ends: [endLine({ ip: IP.calm, by: 'client', openedAt: T0 + 10_000, t: T0 + 50_000 })], missed: [{ kind: 'missed', from: T0 + 20_000, t: T0 + 21_000, packets: 3 }] }), 'missed'],
    ['missed during open calm connection', baseActs, logOf({ open: [{ kind: 'open', t: T0 + 50_000, ip: IP.calm, port: 1, openedAt: T0 + 10_000 }], missed: [{ kind: 'missed', from: T0 + 20_000, t: T0 + 21_000, packets: 1 }] }), 'missed'],
    ['start-not-seen in calm room', baseActs, logOf({ notSeen: [{ kind: 'start-not-seen', t: T0 + 50_000, ip: IP.calm, port: 1, openedAt: null }] }), 'start-not-seen'],
    ['end-not-seen in office room', baseActs, logOf({ notSeen: [{ kind: 'end-not-seen', t: T0 + 150_000, ip: IP.office, port: 1, openedAt: T0 + 110_000 }] }), 'end-not-seen'],
  ])('can-not-tell: %s', (_label, acts, read, needle) => {
    const res = judgeEndedByServer(cfg, acts, read);
    expect(res.row.outcome).toBe('can-not-tell');
    expect(res.row.detail).toContain(needle);
  });

  test('leaves out the connections of the rig itself, and of nobody else', () => {
    const rig = '10.231.0.11';
    const read = logOf({
      open: [{ kind: 'open', t: T0 + 700_000, ip: rig, port: 1, openedAt: T0 }],
      notSeen: [{ kind: 'start-not-seen', t: T0 + 1000, ip: rig, port: 2, openedAt: null }],
    });
    expect(judgeEndedByServer(cfg, baseActs, read).row.detail).toContain(`unknown client address ${rig}`);
    const ips = { calm: IP.calm, overload: IP.overload, [RIG_ITSELF]: rig };
    const { row, summary } = judgeEndedByServer(cfg, [{ ...baseActs[0]!, detail: { ips } }, ...baseActs.slice(1)], read);
    expect(row.outcome).toBe('holds');
    expect(Object.values(summary.byKind).every((c) => c.open === 0 && c.notSeen === 0)).toBe(true);
  });

  test('works for any server, prints cost line, and omits row when logs/ends.log is missing', () => {
    const f = healthyFixture();
    f.acts[0] = { ...f.acts[0]!, detail: { ips: { calm: IP.calm, overload: IP.overload } } };
    const samples: Sample[] = [
      makeSample(0, { endsMemoryBytes: 10 * MB, endsCpuMs: 100 }),
      makeSample(10_000, { endsMemoryBytes: 25 * MB, endsCpuMs: 600 }),
    ];
    expect(endsCostOf(samples)).toEqual({ highestMb: 25, meanCpuCores: 0.05 });

    const withEnds = judgeSoak({ ...f, samples: f.samples.map((s) => ({ ...s, endsMemoryBytes: 25 * MB, endsCpuMs: 500 })), endedLog: logOf() });
    expect(withEnds.rows).toHaveLength(11);
    expect(rowOf(withEnds, ENDED_BY_SERVER_ROW).outcome).toBe('holds');
    expect(formatReport(withEnds)).toContain('Connection recorder: highest memory 25 MB');
    expect(formatReport(withEnds)).toContain('## Ended connections');

    const own = ownFixture();
    const withoutEnds = judgeSoak(own);
    expect(withoutEnds.rows.some((r) => r.name === ENDED_BY_SERVER_ROW)).toBe(false);
    expect(formatReport(withoutEnds)).toContain('logs/ends.log missing');

    const dir = mkdtempSync(join(tmpdir(), 'soak-ends-rep-'));
    try {
      mkdirSync(join(dir, 'logs'));
      writeFileSync(join(dir, 'config.json'), JSON.stringify(f.config));
      writeFileSync(join(dir, 'acts.ndjson'), f.acts.map((a) => JSON.stringify(a)).join('\n'));
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n'));
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n'));
      writeFileSync(join(dir, 'sessions.ndjson'), f.sessions.map((s) => JSON.stringify(s)).join('\n'));
      expect(reportFolder(dir).report.rows.some((r) => r.name === ENDED_BY_SERVER_ROW)).toBe(false);

      writeFileSync(join(dir, 'logs', ENDS_LOG), '{"kind":"listening","t":1}\n{"kind":"over","t":2}\n');
      expect(rowOf(reportFolder(dir).report, ENDED_BY_SERVER_ROW).outcome).toBe('holds');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('corrupt acts.ndjson beyond the last line turns Ended by the server can-not-tell', () => {
    const f = healthyFixture();
    const report = judgeSoak({ ...f, endedLog: logOf(), unreadableFiles: [{ file: 'acts.ndjson', unreadable: 1, onlyLast: false }] });
    expect(rowOf(report, ENDED_BY_SERVER_ROW).outcome).toBe('can-not-tell');
  });
});
