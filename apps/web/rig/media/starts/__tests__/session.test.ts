import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ServerRecipe } from '../../types';
import type { JudgedStart } from '../judged';
import { runVersusSession } from '../session';
import type { Session } from '../table';
import { blocksReplacer, validateSession, valuesReplacer } from '../validate';
import { selectedBlocks, type BlockRecord, type Role, type VersusMeta } from '../verdict';

const T0 = 1_784_000_000_000;
const recipe = (name: string): ServerRecipe => ({
  name, image: 'img', command: [], config: '{key} {secret}', memory: '512m',
});
const makeMeta = (more: Partial<VersusMeta> = {}): VersusMeta => ({
  what: 'join', shape: 'rate400', browser: 'chrome', blocks: 2, startsPerBlock: 3,
  servers: { reference: 'ref-srv', candidate: 'cand-srv' }, state: 'running', stopReason: null, ...more,
});
const makeStart = (no: number): JudgedStart => ({
  no, asked: T0 + no * 1000, end: T0 + no * 1000 + 500, load: 5, throttled: {}, void: [], voidForLoad: false,
  join: {
    connectedMs: 1000,
    heard: ['ben', 'cleo'].map((from) => ({
      from, soundMs: 1000, pictureMs: 1000, windows: [0, 1, 2].map(() => ({ filledPercent: 0, longestGapMs: 0 })),
    })),
  },
});
const makeSession = (role: Role, starts: JudgedStart[], more: Partial<Session> = {}): Session => ({
  what: 'join', shape: 'rate400', wanted: 3, mark: null, starts, liveKit: true,
  out: `/tmp/${role}`, recipe: role === 'reference' ? 'ref-srv' : 'cand-srv', browser: 'chrome',
  versions: { server: '1', viewer: 'Chrome/154', senders: 'Chrome/154', client: '2.25.0' }, failed: null, ...more,
});

describe('runVersusSession', () => {
  test('retries a block once when the server fails to start and then succeeds', async () => {
    const calls: string[] = [];
    const saved: number[] = [];
    const res = await runVersusSession({
      meta: makeMeta({ blocks: 1 }),
      recipes: { reference: recipe('ref-srv'), candidate: recipe('cand-srv') },
      out: '/tmp/out',
      stopped: () => false,
      onSave: (_m, b) => saved.push(b.length),
      runBlock: async ({ role, no, attempt }) => {
        calls.push(`${role}-${no}-${attempt}`);
        if (role === 'reference' && attempt === 1) {
          return { serverStarted: false, session: makeSession(role, [], { failed: 'server stopped' }) };
        }
        return { serverStarted: true, session: makeSession(role, [makeStart(1), makeStart(2), makeStart(3)]) };
      },
    });
    expect(calls).toEqual(['reference-1-1', 'reference-1-2', 'candidate-1-1']);
    expect(saved).toEqual([0, 1, 2, 3, 3]);
    expect(res.meta.state).toBe('finished');
    expect(res.meta.stopReason).toBeNull();
    expect(selectedBlocks(res.blocks).map((b) => `${b.role}:${b.no}:${b.attempt}`)).toEqual(['reference:1:2', 'candidate:1:1']);
  });

  test('stops the session as failed after a second server start failure', async () => {
    const calls: string[] = [];
    const res = await runVersusSession({
      meta: makeMeta({ blocks: 2 }),
      recipes: { reference: recipe('ref-srv'), candidate: recipe('cand-srv') },
      out: '/tmp/out',
      stopped: () => false,
      runBlock: async ({ role, no, attempt }) => {
        calls.push(`${role}-${no}-${attempt}`);
        return { serverStarted: false, session: makeSession(role, [], { failed: 'boom' }) };
      },
    });
    expect(calls).toEqual(['reference-1-1', 'reference-1-2']);
    expect(res.meta.state).toBe('failed');
    expect(res.meta.stopReason).toContain('reference ref-srv failed to start its server twice in block 1: boom');
  });

  test('stops between blocks when interrupted and keeps completed blocks', async () => {
    let stop = false;
    const calls: string[] = [];
    const res = await runVersusSession({
      meta: makeMeta({ blocks: 2 }),
      recipes: { reference: recipe('ref-srv'), candidate: recipe('cand-srv') },
      out: '/tmp/out',
      stopped: () => stop,
      runBlock: async ({ role, no, attempt }) => {
        calls.push(`${role}-${no}-${attempt}`);
        if (calls.length === 2) stop = true;
        return { serverStarted: true, session: makeSession(role, [makeStart(1)]) };
      },
    });
    expect(calls).toEqual(['reference-1-1', 'candidate-1-1']);
    expect(res.meta.state).toBe('interrupted');
    expect(res.blocks).toHaveLength(2);
  });

  test('does not retry a block whose server started and stack broke after two starts', async () => {
    const calls: string[] = [];
    const res = await runVersusSession({
      meta: makeMeta({ blocks: 1 }),
      recipes: { reference: recipe('ref-srv'), candidate: recipe('cand-srv') },
      out: '/tmp/out',
      stopped: () => false,
      runBlock: async ({ role, no, attempt }) => {
        calls.push(`${role}-${no}-${attempt}`);
        if (role === 'reference') {
          return { serverStarted: true, session: makeSession(role, [makeStart(1), makeStart(2)], { failed: 'page fell silent' }) };
        }
        return { serverStarted: true, session: makeSession(role, [makeStart(1), makeStart(2), makeStart(3)]) };
      },
    });
    expect(calls).toEqual(['reference-1-1', 'candidate-1-1']);
    expect(res.meta.state).toBe('finished');
    expect(res.blocks[0]!.session.starts).toHaveLength(2);
  });
});

describe('validateSession and JSON encoding', () => {
  const validBlock = (role: Role, no: number, attempt = 1, more: Partial<BlockRecord> = {}): BlockRecord => ({
    role, no, attempt, serverStarted: true, session: makeSession(role, [makeStart(1)]), ...more,
  });

  test('accepts valid blocks and selects only the last started attempt per slot', () => {
    const meta = makeMeta({ blocks: 1, state: 'finished' });
    const raw = {
      meta,
      blocks: [
        validBlock('reference', 1, 1, { serverStarted: false, session: makeSession('reference', []) }),
        validBlock('reference', 1, 2),
        validBlock('candidate', 1, 1),
        validBlock('candidate', 1, 2, { session: makeSession('candidate', [makeStart(1), makeStart(2)]) }),
      ],
    };
    const checked = validateSession(raw);
    const chosen = selectedBlocks(checked.blocks);
    expect(chosen.map((b) => `${b.role}:${b.no}:${b.attempt}`)).toEqual(['reference:1:2', 'candidate:1:2']);
  });

  test('refuses mismatched metadata, unknown what, bad slots, duplicates, and oversized blocks', () => {
    const meta = makeMeta({ blocks: 1, state: 'finished' });
    const bads: [string, unknown][] = [
      ['meta.what', { meta: { ...meta, what: 'banana' }, blocks: [] }],
      ['what', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [], { what: 'share' }) })] }],
      ['shape', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [], { shape: 'clean' }) })] }],
      ['browser', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [], { browser: 'firefox' }) })] }],
      ['recipe', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [], { recipe: 'other' }) })] }],
      ['slot', { meta, blocks: [validBlock('reference', 2, 1)] }],
      ['duplicate', { meta, blocks: [validBlock('reference', 1, 1), validBlock('reference', 1, 1)] }],
      ['exceeds plan', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [1, 2, 3, 4].map(makeStart)) })] }],
      ['wanted', { meta, blocks: [validBlock('reference', 1, 1, { session: makeSession('reference', [], { wanted: 5 }) })] }],
    ];
    for (const [label, payload] of bads) {
      expect(() => validateSession(payload)).toThrow(label);
    }
  });

  test('refuses invalid blocks.json on --report with exit 1 without writing report.md', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-versus-bad-'));
    try {
      const meta = makeMeta({ blocks: 1, state: 'finished' });
      writeFileSync(join(dir, 'blocks.json'), JSON.stringify({ meta: { ...meta, what: 'banana' }, blocks: [] }));
      const script = resolve(import.meta.dir, '..', 'versus.ts');
      const run = Bun.spawnSync(['bun', script, '--report', dir]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain('refused');
      expect(() => readFileSync(join(dir, 'report.md'))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('encodes NaN and non-finite numbers as broken/never in JSON', () => {
    expect(JSON.parse(JSON.stringify({ a: NaN, b: Infinity, c: null }, blocksReplacer))).toEqual({
      a: 'broken', b: 'broken', c: null,
    });
    expect(JSON.parse(JSON.stringify({ a: NaN, b: Infinity, c: -Infinity, d: null }, valuesReplacer))).toEqual({
      a: 'broken', b: 'never', c: '-never', d: null,
    });
  });
});
