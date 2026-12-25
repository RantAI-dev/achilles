import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Congestion } from '../../metrics/allocator';
import type { JoinNumbers } from '../joinNumbers';
import type { JudgedStart } from '../judged';
import { JOIN_LIMITS, SHARE_LIMITS } from '../limits';
import { versusReport } from '../report';
import type { ShareNumbers } from '../shareNumbers';
import type { Session } from '../table';
import { blockSchedule, judgeStarts, versusExitCode, type BlockRecord, type Role, type VersusMeta } from '../verdict';

const T0 = 1_784_000_000_000;

function joinOf(conn: number | null, more: Partial<JoinNumbers> = {}): JoinNumbers {
  const heard = (from: string) => ({
    from, soundMs: conn, pictureMs: conn,
    windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })),
  });
  return { connectedMs: conn, heard: [heard('ben'), heard('cleo')], ...more };
}

function shareOf(first: number | null, sharp: number | null, frozen: number | null = 0, notSharp: number | null = 0): ShareNumbers {
  return { firstPictureMs: first, sharpMs: sharp, frozenMs: frozen, notSharpMs: notSharp, contrast: sharp === null ? null : 1 };
}

function makeStart(
  no: number,
  what: 'join' | 'share',
  values: { conn?: number | null; sharp?: number | null; first?: number | null; frozen?: number | null; notSharp?: number | null; voidForLoad?: boolean; voidText?: string; allocator?: Congestion | null; join?: JoinNumbers; load?: number },
): JudgedStart {
  const isVoid = values.voidForLoad || values.voidText !== undefined;
  return {
    no, asked: T0 + no * 30_000, end: T0 + no * 30_000 + 20_000, load: values.load ?? 5, throttled: {},
    void: isVoid ? [values.voidText ?? 'ana: throttled'] : [],
    voidForLoad: Boolean(values.voidForLoad),
    ...(what === 'join'
      ? { join: values.join ?? joinOf(values.conn === undefined ? 1000 : values.conn) }
      : { share: shareOf(values.first === undefined ? 1000 : values.first, values.sharp === undefined ? 2000 : values.sharp, values.frozen === undefined ? 0 : values.frozen, values.notSharp === undefined ? 0 : values.notSharp) }),
    ...(values.allocator !== undefined ? { allocator: values.allocator } : {}),
  };
}

function makeBlock(role: Role, no: number, what: 'join' | 'share', starts: JudgedStart[], more: Partial<BlockRecord> = {}): BlockRecord {
  const session: Session = {
    what, shape: what === 'join' ? 'rate400' : 'jitter40', wanted: starts.length, mark: null, starts, liveKit: true,
    out: `/tmp/${role}-${no}`, recipe: role === 'reference' ? 'ref-srv' : 'cand-srv', browser: 'chrome',
    versions: { server: role === 'reference' ? '1.14.1' : '0.2.0', viewer: 'Chrome/154', senders: 'Chrome/154', client: '2.25.0' },
    failed: null,
  };
  return { role, no, attempt: 1, serverStarted: true, session, ...more };
}

function metaOf(what: 'join' | 'share', more: Partial<VersusMeta> = {}): VersusMeta {
  return {
    what, shape: what === 'join' ? 'rate400' : 'jitter40', browser: 'chrome', blocks: 4, startsPerBlock: 3,
    servers: { reference: 'ref-srv', candidate: 'cand-srv' }, state: 'finished', stopReason: null, ...more,
  };
}

const joinBlocks = (role: Role, perBlock: (number | null)[][]): BlockRecord[] =>
  perBlock.map((vals, i) => makeBlock(role, i + 1, 'join', vals.map((conn, j) => makeStart(j + 1, 'join', { conn }))));

const row = (result: ReturnType<typeof judgeStarts>, name: string) => result.rows.find((r) => r.name === name)!;

describe('block schedule', () => {
  test('alternates reference, candidate, candidate, reference', () => {
    expect(blockSchedule(4).map((s) => `${s.role[0]}${s.no}`)).toEqual(['r1', 'c1', 'c2', 'r2', 'r3', 'c3', 'c4', 'r4']);
    expect(blockSchedule(1).map((s) => `${s.role[0]}${s.no}`)).toEqual(['r1', 'c1']);
  });
});

describe('fixed limits', () => {
  test('match the agreed join and share limits', () => {
    expect(JOIN_LIMITS).toEqual({
      connectedMs: 500, soundMs: 500, pictureMs: 1000,
      filled0To5: 5, filled5To10: 10, filled10To20: 2,
      gap0To5Ms: 500, gap5To10Ms: 500, gap10To20Ms: 500,
    });
    expect(SHARE_LIMITS).toEqual({ firstPictureMs: 1000, sharpMs: 3000, frozenMs: 2000, neverSharpPer10: 1 });
  });
});

describe('verdict rules', () => {
  test('says not worse inside the limit when noise is within the limit', () => {
    const blocks = [
      ...joinBlocks('reference', [[1000, 1000, 1000], [1100, 1100, 1100], [1200, 1200, 1200], [1100, 1100, 1100]]),
      ...joinBlocks('candidate', [[1500, 1500, 1500], [1500, 1500, 1500], [1600, 1600, 1600], [2500, 2500, 2500]]),
    ];
    const conn = row(judgeStarts(metaOf('join'), blocks), 'connected, ms');
    expect(conn.noise).toBe(200);
    expect(conn.diff).toBe(450);
    expect(conn.outcome).toBe('not-worse');
  });

  test('says worse when outside both limit and noise', () => {
    const blocks = [
      ...joinBlocks('reference', [[1000, 1000, 1000], [1100, 1100, 1100], [1200, 1200, 1200], [1100, 1100, 1100]]),
      ...joinBlocks('candidate', [[1800, 1800, 1800], [1800, 1800, 1800], [1900, 1900, 1900], [1900, 1900, 1900]]),
    ];
    const conn = row(judgeStarts(metaOf('join'), blocks), 'connected, ms');
    expect(conn.diff).toBe(750);
    expect(conn.noise).toBe(200);
    expect(conn.outcome).toBe('worse');
  });

  test('says can not be told when outside the limit but inside the noise', () => {
    const blocks = [
      ...joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1800, 1800, 1800], [1800, 1800, 1800]]),
      ...joinBlocks('candidate', [[2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000, 2000]]),
    ];
    const conn = row(judgeStarts(metaOf('join'), blocks), 'connected, ms');
    expect(conn.diff).toBe(600);
    expect(conn.noise).toBe(800);
    expect(conn.outcome).toBe('can-not-tell');
  });

  test('requires 3 of 4 candidate block medians inside the limit when noise exceeds it', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1600, 1600, 1600], [1600, 1600, 1600]]);
    // Noise is 600 (> 500). Overall candidate median is 1500 (diff 200 <= 500).
    const threeIn = joinBlocks('candidate', [[1500, 1500, 1500], [1500, 1500, 1500], [1500, 1500, 1500], [2000, 2000, 2000]]);
    const twoIn = joinBlocks('candidate', [[1500, 1500, 1500], [1500, 1500, 1500], [2000, 2000, 2000], [2000, 2000, 2000]]);
    expect(row(judgeStarts(metaOf('join'), [...ref, ...threeIn]), 'connected, ms').outcome).toBe('not-worse');
    expect(row(judgeStarts(metaOf('join'), [...ref, ...twoIn]), 'connected, ms').outcome).toBe('can-not-tell');
  });

  test('treats never as the worst value for medians, worse, and both-never', () => {
    const refFinite = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1100, 1100, 1100], [1100, 1100, 1100]]);
    const candNever = joinBlocks('candidate', [[null, null, 1000], [null, null, 1000], [null, null, 1000], [null, null, 1000]]);
    const r1 = row(judgeStarts(metaOf('join'), [...refFinite, ...candNever]), 'connected, ms');
    expect(r1.candidate).toBeNull();
    expect(r1.diff).toBe(Infinity);
    expect(r1.outcome).toBe('worse');

    const refNever = joinBlocks('reference', [[null, null, null], [null, null, null], [null, null, null], [null, null, null]]);
    const r2 = row(judgeStarts(metaOf('join'), [...refNever, ...candNever]), 'connected, ms');
    expect(r2.diff).toBeNull();
    expect(r2.outcome).toBe('can-not-tell');
  });

  test('forces can not be told when fewer than 12 counted starts or fewer than 3 active blocks', () => {
    const ref12 = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    const cand11 = joinBlocks('candidate', [[2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000]]);
    const tooFew = judgeStarts(metaOf('join'), [...ref12, ...cand11]);
    expect(tooFew.rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);

    const candTwoBlocks = joinBlocks('candidate', [[2000, 2000, 2000, 2000, 2000, 2000], [2000, 2000, 2000, 2000, 2000, 2000], [], []]);
    const tooFewBlocks = judgeStarts(metaOf('join'), [...ref12, ...candTwoBlocks]);
    expect(tooFewBlocks.rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);
  });

  test('forces can not be told when a server has more than 2 of 7 starts void for load', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    // 12 counted + 5 void for load = 17 driven; 5 * 7 = 35 > 17 * 2 = 34.
    const candStarts = (n: number) => Array.from({ length: n }, (_, i) => makeStart(i + 1, 'join', { conn: 2000 }));
    const voidStarts = (n: number) => Array.from({ length: n }, (_, i) => makeStart(i + 10, 'join', { conn: 2000, voidForLoad: true }));
    const cand = [
      makeBlock('candidate', 1, 'join', [...candStarts(4), ...voidStarts(2)]),
      makeBlock('candidate', 2, 'join', [...candStarts(4), ...voidStarts(2)]),
      makeBlock('candidate', 3, 'join', [...candStarts(4), ...voidStarts(1)]),
    ];
    const res = judgeStarts(metaOf('join'), [...ref, ...cand]);
    expect(res.stats.candidate.tooManyForLoad).toBe(true);
    expect(res.rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);
  });

  test('strips not worse while keeping worse when candidate loses 3+ more starts to load', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    // 12 counted + 3 void for load = 15 driven; 3 * 7 = 21 <= 15 * 2 = 30 (not over 2/7), but surplus is 3.
    const voidOne = (b: number, soundMs: number) => makeBlock('candidate', b, 'join', [
      ...Array.from({ length: 4 }, (_, i) => makeStart(i + 1, 'join', { join: joinOf(1000, { heard: [
        { from: 'ben', soundMs, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
        { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
      ] }) })),
      makeStart(5, 'join', { conn: 1000, voidForLoad: true }),
    ]);
    const res = judgeStarts(metaOf('join'), [...ref, voidOne(1, 2000), voidOne(2, 2000), voidOne(3, 2000)]);
    expect(res.stats.candidate.tooManyForLoad).toBe(false);
    expect(res.loadSurplus).toBe(true);
    expect(row(res, 'connected, ms').outcome).toBe('can-not-tell');
    expect(row(res, 'ben: first sound, ms').outcome).toBe('worse');
  });

  test('scales never sharp to the count and keeps not sharp shown only', () => {
    const shareBlock = (role: Role, no: number, sharpFlags: (number | null)[], notSharp = 0) =>
      makeBlock(role, no, 'share', sharpFlags.map((sharp, i) => makeStart(i + 1, 'share', { sharp, notSharp })));
    // Reference: 2 of 20 never sharp (1.0/10); candidate: 3 of 15 never sharp (2.0/10) -> diff 1.0, inside limit 1.0.
    const ref = [0, 1, 2, 3].map((i) => shareBlock('reference', i + 1, i < 2 ? [null, 2000, 2000, 2000, 2000] : [2000, 2000, 2000, 2000, 2000]));
    const candOk = [0, 1, 2].map((i) => shareBlock('candidate', i + 1, [null, 2000, 2000, 2000, 2000], 9000));
    const okRes = judgeStarts(metaOf('share'), [...ref, ...candOk]);
    expect(row(okRes, 'never sharp, per 10').outcome).toBe('not-worse');
    expect(row(okRes, 'not sharp, ms').outcome).toBe('shown');

    // Candidate: 4 of 15 never sharp (2.67/10) -> diff 1.67 > limit 1.0 and > noise 2.0? Raise noise check:
    const refSteady = [0, 1, 2, 3].map((i) => shareBlock('reference', i + 1, [2000, 2000, 2000, 2000, 2000]));
    const candBad = [0, 1, 2].map((i) => shareBlock('candidate', i + 1, [null, 2000, 2000, 2000, 2000]));
    expect(row(judgeStarts(metaOf('share'), [...refSteady, ...candBad]), 'never sharp, per 10').outcome).toBe('worse');

    // Reference: 6 of 20 never sharp (3.0/10); candidate: 8 of 20 never sharp (4.0/10) -> diff 1.0, exact boundary.
    const twenty = (role: Role, neverPerBlock: number[]) =>
      neverPerBlock.map((n, b) => shareBlock(role, b + 1, Array.from({ length: 5 }, (_, i) => (i < n ? null : 2000))));
    const eqRes = judgeStarts(metaOf('share'), [
      ...twenty('reference', [2, 2, 1, 1]),
      ...twenty('candidate', [2, 2, 2, 2]),
    ]);
    expect(row(eqRes, 'never sharp, per 10').outcome).toBe('not-worse');

    // Exact IEEE 754 boundary: ref 4/12 vs cand 13/30 differs by exactly 1/10 (float gives 1.0000000000000009).
    // Candidate has 3 of 4 blocks inside the limit (3/7, 3/7, 2/6 vs 4/12), so the float boundary decides it.
    const mk = (n: number, len: number) => Array.from({ length: len }, (_, i) => (i < n ? null : 2000));
    const fpRes = judgeStarts(metaOf('share'), [
      shareBlock('reference', 1, mk(2, 4)),
      shareBlock('reference', 2, mk(1, 4)),
      shareBlock('reference', 3, mk(1, 4)),
      shareBlock('candidate', 1, mk(5, 10)),
      shareBlock('candidate', 2, mk(3, 7)),
      shareBlock('candidate', 3, mk(3, 7)),
      shareBlock('candidate', 4, mk(2, 6)),
    ]);
    expect(row(fpRes, 'never sharp, per 10').outcome).toBe('not-worse');
  });

  test('judges ref-never/cand-finite as not worse and finite-noise-with-never as can not be told', () => {
    const refAllNever = joinBlocks('reference', [[null, null, null], [null, null, null], [null, null, null], [null, null, null]]);
    const candFinite = joinBlocks('candidate', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    const rBetter = row(judgeStarts(metaOf('join'), [...refAllNever, ...candFinite]), 'connected, ms');
    expect(rBetter.diff).toBe(-Infinity);
    expect(rBetter.outcome).toBe('not-worse');

    const refOneNever = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [null, null, null]]);
    const candNever = joinBlocks('candidate', [[null, null, null], [null, null, null], [null, null, null], [null, null, null]]);
    const rNoiseInf = row(judgeStarts(metaOf('join'), [...refOneNever, ...candNever]), 'connected, ms');
    expect(rNoiseInf.noise).toBe(Infinity);
    expect(rNoiseInf.outcome).toBe('can-not-tell');
  });

  test('counts a sender never heard as never in its share and gap', () => {
    const silent = { from: 'ben', soundMs: null, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: null, longestGapMs: null })) };
    const good = joinOf(1000);
    const blocks = [
      ...joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000])),
      ...[1, 2, 3, 4].map((b) => makeBlock('candidate', b, 'join', [1, 2, 3].map((no) =>
        makeStart(no, 'join', { join: no === 1 ? good : { ...good, heard: [silent, good.heard[1]!] } })))),
    ];
    const res = judgeStarts(metaOf('join'), blocks);
    expect(row(res, 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('worse');
    expect(row(res, 'ben: longest gap 10 to 20 s, ms').outcome).toBe('worse');
    expect(row(res, 'cleo: filled-in sound 0 to 5 s, %').outcome).toBe('not-worse');
  });

  test('uses per-window filled-in and gap limits for join and skips undefined windows', () => {
    const withWin = (role: Role, filled: number[], gap: number[]) =>
      [0, 1, 2, 3].map((b) => makeBlock(role, b + 1, 'join', [0, 1, 2].map((i) => makeStart(i + 1, 'join', {
        join: joinOf(1000, { heard: [
          { from: 'ben', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map((w) => ({ filledPercent: filled[w]!, longestGapMs: gap[w]! })) },
          { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: null, longestGapMs: null })) },
        ] }),
      }))));
    const res = judgeStarts(metaOf('join'), [
      ...withWin('reference', [0, 0, 0], [0, 0, 0]),
      ...withWin('candidate', [5, 10, 2.5], [500, 501, 0]),
    ]);
    expect(row(res, 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('not-worse');
    expect(row(res, 'ben: filled-in sound 5 to 10 s, %').outcome).toBe('not-worse');
    expect(row(res, 'ben: filled-in sound 10 to 20 s, %').outcome).toBe('worse');
    expect(row(res, 'ben: longest gap 0 to 5 s, ms').outcome).toBe('not-worse');
    expect(row(res, 'ben: longest gap 5 to 10 s, ms').outcome).toBe('worse');
    expect(row(res, 'cleo: filled-in sound 0 to 5 s, %').outcome).toBe('can-not-tell');
  });
});

describe('report, exit codes, and --report', () => {
  test('puts browser, shape, names, versions on line 1, counts on line 2, and allocator state only on reference', () => {
    const ref = [makeBlock('reference', 1, 'share', [
      makeStart(1, 'share', { allocator: { began: 'DEFICIENT', turnedAfterMs: null, deficientMs: 1000, stayed: true } }),
      makeStart(2, 'share', { allocator: null }),
    ])];
    const cand = [makeBlock('candidate', 1, 'share', [makeStart(1, 'share', {})])];
    const meta = metaOf('share');
    const result = judgeStarts(meta, [...ref, ...cand]);
    const { markdown } = versusReport(meta, [...ref, ...cand], result);
    const lines = markdown.split('\n');
    expect(lines[0]).toBe('# Chrome, jitter40, ref-srv (server 1.14.1, viewer Chrome/154, senders Chrome/154, client 2.25.0) vs cand-srv (server 0.2.0, viewer Chrome/154, senders Chrome/154, client 2.25.0)');
    expect(lines[1]).toBe('0 rows not worse, 0 worse, 4 open. This is not a pass. reference has 2 counted starts (needs 12). reference has 1 blocks with a counted start (needs 3). candidate has 1 counted starts (needs 12). candidate has 1 blocks with a counted start (needs 3).');
    expect(markdown).toContain('| 1 | 1 | 5.0 | 1.0 | 2.0 | 0.0 | 0.0 | DEFICIENT | 1.0 | ok |');
    expect(markdown).toContain('| 1 | 2 | 5.0 | 1.0 | 2.0 | 0.0 | 0.0 | not logged | - | ok |');
    const candSection = markdown.split('## candidate:')[1]!;
    expect(candSection).not.toContain('began');

    const joinRef = [makeBlock('reference', 1, 'join', [makeStart(1, 'join', { allocator: { began: 'STABLE', turnedAfterMs: null, deficientMs: 0, stayed: false } })])];
    const joinMd = versusReport(metaOf('join'), joinRef, judgeStarts(metaOf('join'), joinRef)).markdown;
    expect(joinMd).toContain('| began | DEFICIENT s | state |');
    expect(joinMd).toContain('| STABLE | 0.0 | ok |');
  });

  test('matches compare exit codes', () => {
    const empty = judgeStarts(metaOf('join'), []);
    expect(versusExitCode(metaOf('join'), empty, false)).toBe(1);
    expect(versusExitCode(metaOf('join'), empty, true)).toBe(130);
    expect(versusExitCode(metaOf('join', { state: 'failed', stopReason: 'boom' }), empty, false)).toBe(1);
    const blocks = [...joinBlocks('reference', [[1000]]), ...joinBlocks('candidate', [[1000]])];
    expect(versusExitCode(metaOf('join'), judgeStarts(metaOf('join'), blocks), false)).toBe(0);
  });

  test('re-judges a saved folder with --report without running anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-versus-test-'));
    try {
      const blocks = [...joinBlocks('reference', [[1000, 1000]]), ...joinBlocks('candidate', [[1100, 1100]])];
      const meta = metaOf('join', { blocks: 1, startsPerBlock: 2 });
      writeFileSync(join(dir, 'blocks.json'), JSON.stringify({ meta, blocks }));
      const script = resolve(import.meta.dir, '..', 'versus.ts');
      const run = Bun.spawnSync(['bun', script, '--report', dir]);
      expect(run.exitCode).toBe(0);
      const report = readFileSync(join(dir, 'report.md'), 'utf8');
      expect(report).toContain('0 rows not worse, 0 worse, 17 open. This is not a pass.');
      expect(report).toContain('can not be told');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
