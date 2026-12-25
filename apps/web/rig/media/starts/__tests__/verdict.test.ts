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
import { blocksReplacer } from '../validate';
import { blockSchedule, isPass, judgeStarts, versusExitCode, type BlockRecord, type Role, type VersusMeta } from '../verdict';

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

describe('block schedule and fixed limits', () => {
  test('alternates reference, candidate, candidate, reference', () => {
    expect(blockSchedule(4).map((s) => `${s.role[0]}${s.no}`)).toEqual(['r1', 'c1', 'c2', 'r2', 'r3', 'c3', 'c4', 'r4']);
    expect(blockSchedule(1).map((s) => `${s.role[0]}${s.no}`)).toEqual(['r1', 'c1']);
  });

  test('matches the agreed join and share limits', () => {
    expect(JOIN_LIMITS).toEqual({
      connectedMs: 500, soundMs: 500, pictureMs: 1000,
      filled0To5: 5, filled5To10: 10, filled10To20: 2,
      gap0To5Ms: 500, gap5To10Ms: 500, gap10To20Ms: 500,
      neverConnectedPer10: 0, neverHeardPer10: 0, neverSeenPer10: 1,
    });
    expect(SHARE_LIMITS).toEqual({ firstPictureMs: 1000, sharpMs: 3000, frozenMs: 2000, neverSharpPer10: 1 });
  });
});

describe('review counter-examples and edge cases', () => {
  test('CE1: minority never (4/12) fails join count rows and is not a pass', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    const cand = joinBlocks('candidate', [[null, 1000, 1400], [null, 1000, 1400], [null, 1000, 1400], [null, 1000, 1400]]);
    const meta = metaOf('join');
    const res = judgeStarts(meta, [...ref, ...cand]);
    expect(row(res, 'connected, ms').outcome).toBe('can-not-tell');
    expect(row(res, 'never connected, per 10').outcome).toBe('worse');
    expect(row(res, 'ben: never heard, per 10').outcome).toBe('worse');
    expect(row(res, 'cleo: never seen, per 10').outcome).toBe('worse');
    expect(isPass(meta, res)).toBe(false);
    expect(versusReport(meta, [...ref, ...cand], res).summary).toContain('RESULT: not a pass');
  });

  test('CE2: catastrophic tail block (10000 ms) is blocked by single-starts 80% rule', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    const cand = joinBlocks('candidate', [[1500, 1500, 1500], [1500, 1500, 1500], [1500, 1500, 1500], [10_000, 10_000, 10_000]]);
    expect(row(judgeStarts(metaOf('join'), [...ref, ...cand]), 'connected, ms').outcome).toBe('can-not-tell');
  });

  test('CE4: drift with unequal block sizes fails neighbour pairing', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [4000, 4000, 4000, 4000, 4000, 4000, 4000, 4000, 4000]]);
    const cand = joinBlocks('candidate', [[1600, 1600, 1600], [1600, 1600, 1600], [1600, 1600, 1600], [4000, 4000, 4000]]);
    const r = row(judgeStarts(metaOf('join'), [...ref, ...cand]), 'connected, ms');
    expect(r.diff).toBe(-900);
    expect(r.outcome).toBe('can-not-tell');
  });

  test('CE5: 2 of 20 void for load (10 pts < 15 pts) stays not worse', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000, 1000, 1000]));
    const cand = [1, 2, 3, 4].map((b) => makeBlock('candidate', b, 'join', [
      makeStart(1, 'join', { conn: 1400 }), makeStart(2, 'join', { conn: 1400 }),
      makeStart(3, 'join', { conn: 1400 }), makeStart(4, 'join', { conn: 1400 }),
      b <= 2 ? makeStart(5, 'join', { conn: 5000, voidForLoad: true }) : makeStart(5, 'join', { conn: 1400 }),
    ]));
    const res = judgeStarts(metaOf('join', { startsPerBlock: 5 }), [...ref, ...cand]);
    expect(res.candLostMoreLoad).toBe(false);
    expect(row(res, 'connected, ms').outcome).toBe('not-worse');
  });

  test('CE7: row defined in only 1 of 4 blocks is can not be told', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const cand = [1, 2, 3, 4].map((b) => makeBlock('candidate', b, 'join', [1, 2, 3].map((no) => makeStart(no, 'join', {
      join: joinOf(1000, { heard: [
        { from: 'ben', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: b === 1 ? 0 : null, longestGapMs: 0 })) },
        { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
      ] }),
    }))));
    expect(row(judgeStarts(metaOf('join'), [...ref, ...cand]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('can-not-tell');

    // 3 active blocks on each side with 12 values each, but only 2 overlapping block numbers -> usable pairs < 3.
    const filled = (role: Role, active: readonly number[]) => [1, 2, 3, 4].map((b) => makeBlock(role, b, 'join', [1, 2, 3, 4].map((no) => makeStart(no, 'join', {
      join: joinOf(1000, { heard: [
        { from: 'ben', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: active.includes(b) ? 0 : null, longestGapMs: 0 })) },
        { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
      ] }),
    }))));
    const nonOverlap = judgeStarts(metaOf('join', { startsPerBlock: 4 }), [...filled('reference', [1, 2, 3]), ...filled('candidate', [1, 2, 4])]);
    expect(row(nonOverlap, 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('can-not-tell');
  });

  test('E1 and R1b: exit 1 for one-sided zero and unfinished sessions', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const candEmpty = joinBlocks('candidate', [[], [], [], []]);
    expect(versusExitCode(metaOf('join'), judgeStarts(metaOf('join'), [...ref, ...candEmpty]), false)).toBe(1);

    const cand = joinBlocks('candidate', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const runningMeta = metaOf('join', { state: 'running' });
    const runningRes = judgeStarts(runningMeta, [...ref, ...cand]);
    expect(versusExitCode(runningMeta, runningRes, false)).toBe(1);
    expect(isPass(runningMeta, runningRes)).toBe(false);
    expect(versusReport(runningMeta, [...ref, ...cand], runningRes).summary).toContain('RESULT: not a pass');
  });

  test('NaN is broken live and after blocks.json round-trip, never turning into worse', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const candNaN = joinBlocks('candidate', [[NaN, NaN, 1000], [NaN, NaN, 1000], [NaN, NaN, 1000], [NaN, 1000, 1000]]);
    const live = row(judgeStarts(metaOf('join'), [...ref, ...candNaN]), 'connected, ms');
    const roundTripped = JSON.parse(JSON.stringify([...ref, ...candNaN], blocksReplacer)) as BlockRecord[];
    const reloaded = row(judgeStarts(metaOf('join'), roundTripped), 'connected, ms');
    expect(live.broken).toBe(true);
    expect(reloaded.broken).toBe(true);
    expect(live.outcome).toBe('can-not-tell');
    expect(reloaded.outcome).toBe('can-not-tell');

    // One broken start alongside 12 clean starts still removes not-worse.
    const candOneNaN = [
      makeBlock('candidate', 1, 'join', [1, 2, 3, 4].map((no) => makeStart(no, 'join', { conn: no === 4 ? NaN : 1000 }))),
      ...joinBlocks('candidate', [[1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]).map((b, i) => ({ ...b, no: i + 2 })),
    ];
    const r = row(judgeStarts(metaOf('join'), [...ref, ...candOneNaN]), 'connected, ms');
    expect(r.broken).toBe(true);
    expect(r.outcome).toBe('can-not-tell');
  });

  test('treats undefined as broken in a count row while keeping it not measured in a value row', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const cand = joinBlocks('candidate', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    (cand[0]!.session.starts[0]!.join as { connectedMs: number | undefined }).connectedMs = undefined;
    const res = judgeStarts(metaOf('join'), [...ref, ...cand]);
    const neverConn = row(res, 'never connected, per 10');
    expect(neverConn.broken).toBe(true);
    expect(neverConn.outcome).toBe('can-not-tell');
    const conn = row(res, 'connected, ms');
    expect(conn.broken).toBe(false);
  });
});

describe('verdict rules', () => {
  test('neighbour pairs control both not worse and worse (including null candidate blocks)', () => {
    const ref = joinBlocks('reference', [[1000, 1000, 1000], [1100, 1100, 1100], [1200, 1200, 1200], [1100, 1100, 1100]]);
    // 3 of 4 candidate blocks inside limit, 10 of 12 starts (83.3%) inside limit, none past slowest ref (1200) + limit (500) -> not-worse.
    const okCand = joinBlocks('candidate', [[1500, 1500, 1500], [1600, 1600, 1600], [1600, 1600, 1600], [1500, 1700, 1700]]);
    expect(row(judgeStarts(metaOf('join'), [...ref, ...okCand]), 'connected, ms').outcome).toBe('not-worse');

    // Dropping null candidate block medians from pairs would leave 3/3 inside instead of 3/5 (< 4).
    const ref5 = joinBlocks('reference', [1, 2, 3, 4, 5].map(() => [1000, 1000, 1000]));
    const cand5 = joinBlocks('candidate', [[1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000], [null], [null]]);
    expect(row(judgeStarts(metaOf('join', { blocks: 5, startsPerBlock: 5 }), [...ref5, ...cand5]), 'connected, ms').outcome).toBe('can-not-tell');

    // Worse needs >= 3/4 pairs outside limit AND diff > noise.
    const allBad = joinBlocks('candidate', [[1800, 1800, 1800], [1800, 1800, 1800], [1900, 1900, 1900], [1900, 1900, 1900]]);
    expect(row(judgeStarts(metaOf('join'), [...ref, ...allBad]), 'connected, ms').outcome).toBe('worse');

    // Outside limit and noise, but only 2/4 pairs outside -> can-not-tell.
    const refFlat = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const twoBad = joinBlocks('candidate', [[1000], [1000], [2000, 2000, 2000, 2000, 2000], [2000, 2000, 2000, 2000, 2000]]);
    const twoBadRow = row(judgeStarts(metaOf('join', { startsPerBlock: 5 }), [...refFlat, ...twoBad]), 'connected, ms');
    expect(twoBadRow.diff).toBe(1000);
    expect(twoBadRow.noise).toBe(0);
    expect(twoBadRow.outcome).toBe('can-not-tell');
  });

  test('count rows require 2 extra failures for worse and treat never connected as never heard/seen', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    // 1 failed join of 12: above limit 0 (not pass) but below 2 extra (not worse) -> can-not-tell.
    const oneBad = joinBlocks('candidate', [[null, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000], [1000, 1000, 1000]]);
    const oneRes = judgeStarts(metaOf('join'), [...ref, ...oneBad]);
    expect(row(oneRes, 'never connected, per 10').outcome).toBe('can-not-tell');
    expect(row(oneRes, 'ben: never heard, per 10').outcome).toBe('can-not-tell');
    expect(row(oneRes, 'ben: never seen, per 10').outcome).toBe('not-worse');

    // Never connected counts as never heard even if heard.soundMs is finite.
    const disconnected = joinBlocks('candidate', [1, 2, 3, 4].map((b) => [
      b <= 2 ? null : 1000, 1000, 1000,
    ]));
    disconnected[0]!.session.starts[0]!.join = joinOf(null, { heard: [
      { from: 'ben', soundMs: 900, pictureMs: 900, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
      { from: 'cleo', soundMs: 900, pictureMs: 900, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
    ] });
    const discRes = judgeStarts(metaOf('join'), [...ref, ...disconnected]);
    expect(row(discRes, 'never connected, per 10').counts!.candidate).toEqual([2, 12]);
    expect(row(discRes, 'ben: never heard, per 10').counts!.candidate).toEqual([2, 12]);
    expect(row(discRes, 'never connected, per 10').outcome).toBe('worse');

    // Single never seen (1/12 = 0.83/10 <= 1) passes; 2/12 (>1, excess 2) is worse.
    expect(row(discRes, 'ben: never seen, per 10').outcome).toBe('worse');
  });

  test('below 80% single starts may be up to 10 points less than the share of the reference', () => {
    // Reference spreads widely: 8/12 (66.7%) within 500 of its own median 1000.
    const ref = joinBlocks('reference', [[400, 1000, 2000], [400, 1000, 2000], [400, 1000, 2000], [400, 1000, 2000]]);
    const candSame = joinBlocks('candidate', [[400, 1000, 2000], [400, 1000, 2000], [400, 1000, 2000], [400, 1000, 2000]]);
    expect(row(judgeStarts(metaOf('join'), [...ref, ...candSame]), 'connected, ms').outcome).toBe('not-worse');
    // 7/12 is 8 points less and passes, 6/12 is 17 points less and does not; median and 3 of 4 pairs hold in both.
    const usual = [400, 1000, 2000];
    const outcome = (last: number[]) =>
      row(judgeStarts(metaOf('join'), [...ref, ...joinBlocks('candidate', [usual, usual, usual, last])]), 'connected, ms').outcome;
    expect(outcome([400, 2000, 2000])).toBe('not-worse');
    expect(outcome([2000, 2000, 2000])).toBe('can-not-tell');
  });

  test('the report says never, not broken, when one side never got there', () => {
    const [good, never] = [[1000, 1000, 1000], [null, null, null]];
    const all = (role: Role, starts: (number | null)[]) => joinBlocks(role, [starts, starts, starts, starts]);
    const line = (blocks: BlockRecord[]) => {
      const meta = metaOf('join');
      return versusReport(meta, blocks, judgeStarts(meta, blocks)).markdown.split('\n').find((l) => l.startsWith('| connected, ms'));
    };
    expect(line([...all('reference', never), ...all('candidate', good)])).toStartWith('| connected, ms | never | 1000 | -never |');
    expect(line([...all('reference', good), ...all('candidate', never)])).toStartWith('| connected, ms | 1000 | never | never |');
  });

  test('symmetric 15-point load-void gap removes not worse (+15) or worse (-15)', () => {
    const mk = (role: Role, voidCount: number, conn: number) =>
      [0, 1, 2, 3].map((b) => makeBlock(role, b + 1, 'join', [
        ...Array.from({ length: 5 }, (_, i) => makeStart(i + 1, 'join', { conn, voidForLoad: b * 5 + i < voidCount })),
      ]));
    // Candidate loses 3/20 (15 pts) more: connected (inside) loses not-worse; ben sound stays worse.
    const candMore = [...mk('reference', 0, 1000), ...mk('candidate', 3, 1000)];
    candMore.slice(4).forEach((b) => b.session.starts.forEach((s) => { s.join!.heard[0]!.soundMs = 2000; }));
    const res1 = judgeStarts(metaOf('join', { startsPerBlock: 5 }), candMore);
    expect(res1.candLostMoreLoad).toBe(true);
    expect(row(res1, 'connected, ms').outcome).toBe('can-not-tell');
    expect(row(res1, 'never connected, per 10').outcome).toBe('can-not-tell');
    expect(row(res1, 'ben: first sound, ms').outcome).toBe('worse');

    // Reference loses 3/20 (15 pts) more: ben sound (outside) loses worse; connected stays not-worse.
    const refMore = [...mk('reference', 3, 1000), ...mk('candidate', 0, 1000)];
    refMore.slice(4).forEach((b) => b.session.starts.forEach((s) => { s.join!.heard[0]!.soundMs = 2000; }));
    const res2 = judgeStarts(metaOf('join', { startsPerBlock: 5 }), refMore);
    expect(res2.refLostMoreLoad).toBe(true);
    expect(row(res2, 'connected, ms').outcome).toBe('not-worse');
    expect(row(res2, 'ben: first sound, ms').outcome).toBe('can-not-tell');
  });

  test('enforces minimum starts, active blocks, and 2-of-7 load limit', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const cand11 = joinBlocks('candidate', [[2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000, 2000], [2000, 2000]]);
    expect(judgeStarts(metaOf('join'), [...ref, ...cand11]).rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);

    const twoBlocks = joinBlocks('candidate', [[2000, 2000, 2000, 2000, 2000, 2000], [2000, 2000, 2000, 2000, 2000, 2000], [], []]);
    expect(judgeStarts(metaOf('join'), [...ref, ...twoBlocks]).rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);

    const candHeavy = [
      makeBlock('candidate', 1, 'join', [1, 2, 3, 4].map((n) => makeStart(n, 'join', { conn: 2000 })).concat([5, 6].map((n) => makeStart(n, 'join', { voidForLoad: true })))),
      makeBlock('candidate', 2, 'join', [1, 2, 3, 4].map((n) => makeStart(n, 'join', { conn: 2000 })).concat([5, 6].map((n) => makeStart(n, 'join', { voidForLoad: true })))),
      makeBlock('candidate', 3, 'join', [1, 2, 3, 4].map((n) => makeStart(n, 'join', { conn: 2000 })).concat([makeStart(5, 'join', { voidForLoad: true })])),
    ];
    expect(judgeStarts(metaOf('join'), [...ref, ...candHeavy]).rows.every((r) => r.outcome === 'can-not-tell')).toBe(true);
  });

  test('never sharp uses pooled count rules and keeps not sharp shown only', () => {
    const shareBlock = (role: Role, no: number, sharpFlags: (number | null)[], notSharp = 0) =>
      makeBlock(role, no, 'share', sharpFlags.map((sharp, i) => makeStart(i + 1, 'share', { sharp, notSharp })));
    const mk = (n: number, len: number) => Array.from({ length: len }, (_, i) => (i < n ? null : 2000));
    // ref 4/12 vs cand 13/30: exact diff 1/10 (IEEE float gives 1.0000000000000009).
    const fpRes = judgeStarts(metaOf('share'), [
      shareBlock('reference', 1, mk(2, 4)), shareBlock('reference', 2, mk(1, 4)), shareBlock('reference', 3, mk(1, 4)),
      shareBlock('candidate', 1, mk(5, 10)), shareBlock('candidate', 2, mk(3, 7)),
      shareBlock('candidate', 3, mk(3, 7)), shareBlock('candidate', 4, mk(2, 6)),
    ]);
    expect(row(fpRes, 'never sharp, per 10').outcome).toBe('not-worse');
    expect(row(fpRes, 'not sharp, ms').outcome).toBe('shown');

    const ref0 = [1, 2, 3, 4].map((b) => shareBlock('reference', b, [2000, 2000, 2000]));
    const cand2 = [1, 2, 3, 4].map((b) => shareBlock('candidate', b, b <= 2 ? [null, 2000, 2000] : [2000, 2000, 2000]));
    expect(row(judgeStarts(metaOf('share'), [...ref0, ...cand2]), 'never sharp, per 10').outcome).toBe('worse');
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

  test('handles ref-never/cand-finite, cand-never/ref-finite, and both-never', () => {
    const refNever = joinBlocks('reference', [1, 2, 3, 4].map(() => [null, null, null]));
    const candFinite = joinBlocks('candidate', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    expect(row(judgeStarts(metaOf('join'), [...refNever, ...candFinite]), 'connected, ms').outcome).toBe('not-worse');

    const refFinite = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const candNever = joinBlocks('candidate', [1, 2, 3, 4].map(() => [null, null, null]));
    const r = row(judgeStarts(metaOf('join'), [...refFinite, ...candNever]), 'connected, ms');
    expect(r.diff).toBe(Infinity);
    expect(r.outcome).toBe('worse');
    expect(row(judgeStarts(metaOf('join'), [...refNever, ...candNever]), 'connected, ms').outcome).toBe('can-not-tell');
  });

  test('blocks not worse when at least 2 candidate starts are slower than slowest reference plus limit', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [400, 400, 400, 2000, 2000]));
    const candFiveSlow = joinBlocks('candidate', [
      [800, 800, 800, 800, 10_000],
      [800, 800, 800, 800, 10_000],
      [800, 800, 800, 800, 10_000],
      [800, 800, 800, 10_000, 10_000],
    ]);
    const meta = metaOf('join', { startsPerBlock: 5 });
    expect(row(judgeStarts(meta, [...ref, ...candFiveSlow]), 'connected, ms').outcome).toBe('can-not-tell');

    const candOneSlow = joinBlocks('candidate', [
      [800, 800, 800, 800, 10_000],
      [800, 800, 800, 800, 800],
      [800, 800, 800, 800, 800],
      [800, 800, 800, 800, 800],
    ]);
    expect(row(judgeStarts(meta, [...ref, ...candOneSlow]), 'connected, ms').outcome).toBe('not-worse');

    const candAtBoundary = joinBlocks('candidate', [
      [800, 800, 800, 800, 2500],
      [800, 800, 800, 800, 2500],
      [800, 800, 800, 800, 800],
      [800, 800, 800, 800, 800],
    ]);
    expect(row(judgeStarts(meta, [...ref, ...candAtBoundary]), 'connected, ms').outcome).toBe('not-worse');

    // Two candidate `never` starts are slower than every finite reference start; a reference with `never` has no slowest start.
    const candTwoNever = joinBlocks('candidate', [
      [800, 800, 800, 800, null],
      [800, 800, 800, 800, null],
      [800, 800, 800, 800, 800],
      [800, 800, 800, 800, 800],
    ]);
    expect(row(judgeStarts(meta, [...ref, ...candTwoNever]), 'connected, ms').outcome).toBe('can-not-tell');
    const refWithNever = joinBlocks('reference', [
      [400, 400, 400, 2000, null],
      [400, 400, 400, 2000, 2000],
      [400, 400, 400, 2000, 2000],
      [400, 400, 400, 2000, 2000],
    ]);
    expect(row(judgeStarts(meta, [...refWithNever, ...candFiveSlow]), 'connected, ms').outcome).toBe('not-worse');
  });

  test('counts a pair with counted starts but no value on one side as outside for not worse and unproven for worse', () => {
    const filledBlocks = (role: Role, values: (number | null)[][]) =>
      values.map((vals, i) => makeBlock(role, i + 1, 'join', vals.map((v, j) => makeStart(j + 1, 'join', {
        join: joinOf(1000, { heard: [
          { from: 'ben', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: v, longestGapMs: 0 })) },
          { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
        ] }),
      }))));
    const meta = metaOf('join', { blocks: 5, startsPerBlock: 4 });
    const ref = filledBlocks('reference', [1, 2, 3, 4, 5].map(() => [0, 0, 0, 0]));

    // 3 pairs inside, 2 where candidate has counted starts with no filled-in value (needed 4 of 5).
    const candTwoEmpty = filledBlocks('candidate', [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [null, null, null, null], [null, null, null, null]]);
    expect(row(judgeStarts(meta, [...ref, ...candTwoEmpty]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('can-not-tell');

    // 4 pairs inside, 1 empty (4 of 5 inside, needed 4).
    const candOneEmpty = filledBlocks('candidate', [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [null, null, null, null]]);
    expect(row(judgeStarts(meta, [...ref, ...candOneEmpty]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('not-worse');

    // 3 pairs outside, 2 empty (needed 4 of 5 outside for worse).
    const candThreeOutTwoEmpty = filledBlocks('candidate', [[90, 90, 90, 90], [90, 90, 90, 90], [90, 90, 90, 90], [null, null, null, null], [null, null, null, null]]);
    expect(row(judgeStarts(meta, [...ref, ...candThreeOutTwoEmpty]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('can-not-tell');

    // An all-void block (no counted starts) stays out of the pair denominator (3 of 3 inside stays not-worse).
    const candOneEmptyOneVoid = [
      ...filledBlocks('candidate', [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [null, null, null, null]]),
      makeBlock('candidate', 5, 'join', [makeStart(1, 'join', { voidText: 'ana: stalled 300 ms' })]),
    ];
    expect(row(judgeStarts(meta, [...ref, ...candOneEmptyOneVoid]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('not-worse');
  });

  test('treats higher filled-in sound as worse and lower filled-in sound as not worse', () => {
    const filledBlocks = (role: Role, percent: number) =>
      [1, 2, 3, 4].map((b) => makeBlock(role, b, 'join', [1, 2, 3].map((no) => makeStart(no, 'join', {
        join: joinOf(1000, { heard: [
          { from: 'ben', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: percent, longestGapMs: 0 })) },
          { from: 'cleo', soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })) },
        ] }),
      }))));
    const meta = metaOf('join');
    expect(row(judgeStarts(meta, [...filledBlocks('reference', 0), ...filledBlocks('candidate', 90)]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('worse');
    expect(row(judgeStarts(meta, [...filledBlocks('reference', 90), ...filledBlocks('candidate', 0)]), 'ben: filled-in sound 0 to 5 s, %').outcome).toBe('not-worse');
  });
});

describe('report, values.json, exit codes, and --report', () => {
  test('emits exact RESULT lines and pass boolean', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const cand = joinBlocks('candidate', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    const meta = metaOf('join');
    const passRes = judgeStarts(meta, [...ref, ...cand]);
    const passReport = versusReport(meta, [...ref, ...cand], passRes);
    expect(passReport.markdown.split('\n')[1]!.startsWith('RESULT: all rows not worse')).toBe(true);
    expect(passReport.summary.startsWith('RESULT: all rows not worse')).toBe(true);
    expect(JSON.parse(passReport.values).pass).toBe(true);

    const runningReport = versusReport(metaOf('join', { state: 'running' }), [...ref, ...cand], passRes);
    expect(runningReport.markdown.split('\n')[1]!.startsWith('RESULT: not a pass')).toBe(true);
    expect(JSON.parse(runningReport.values).pass).toBe(false);
  });

  test('writes Infinity as never in values.json and allocator columns only on reference', () => {
    const ref = joinBlocks('reference', [1, 2, 3, 4].map(() => [1000, 1000, 1000]));
    ref[0]!.session.starts[0]!.allocator = { began: 'DEFICIENT', turnedAfterMs: null, deficientMs: 1000, stayed: true };
    const cand = joinBlocks('candidate', [1, 2, 3, 4].map(() => [null, null, null]));
    const report = versusReport(metaOf('join'), [...ref, ...cand], judgeStarts(metaOf('join'), [...ref, ...cand]));
    const parsed = JSON.parse(report.values) as { result: { rows: { name: string; diff: unknown }[] } };
    expect(parsed.result.rows.find((r) => r.name === 'connected, ms')!.diff).toBe('never');
    expect(report.markdown).toContain('| began | DEFICIENT s | state |');
    expect(report.markdown).toContain('| DEFICIENT | 1.0 | ok |');
    expect(report.markdown.split('## candidate:')[1]!).not.toContain('began');
  });

  test('matches exit code rules and re-judges a saved folder with --report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-versus-test-'));
    try {
      const blocks = [...joinBlocks('reference', [[1000, 1000]]), ...joinBlocks('candidate', [[1100, 1100]])];
      const meta = metaOf('join', { blocks: 4, startsPerBlock: 2, state: 'finished' });
      blocks.forEach((b) => { b.session.wanted = 2; });
      writeFileSync(join(dir, 'blocks.json'), JSON.stringify({ meta, blocks }));
      const script = resolve(import.meta.dir, '..', 'versus.ts');
      const run = Bun.spawnSync(['bun', script, '--report', dir]);
      expect(run.exitCode).toBe(0);
      const outLines = run.stdout.toString().trimEnd().split('\n');
      expect(outLines.at(-1)!.startsWith('RESULT: not a pass')).toBe(true);
      const report = readFileSync(join(dir, 'report.md'), 'utf8');
      expect(report.split('\n')[1]!.startsWith('RESULT: not a pass')).toBe(true);
      expect(versusExitCode(meta, judgeStarts(meta, blocks), true, 143)).toBe(143);
      expect(versusExitCode(meta, judgeStarts(meta, blocks), true, 129)).toBe(129);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
