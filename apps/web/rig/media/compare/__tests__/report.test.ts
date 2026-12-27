import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { compareServers } from '../compare';
import { identityOf } from '../identity';
import type { Stranger } from '../../run/result';
import type { RunOne, RunResult, ServerUse } from '../oneRun';
import { parseOptions } from '../options';
import type { Row } from '../rows';
import { machine, recipe, result, use, value } from './made';

const RATE = 'rate400';

/** A candidate that freezes 9 s longer on the rate step, and never gets back to the top layer. */
const slower: RunOne = async ({ out, recipe: server }) => {
  const other = server.name === 'other';
  const jitter = basename(dirname(out)).startsWith('noise') && basename(out) === 'b' ? 300 : 0;
  return result([
    value(RATE, 'frozenMs', (other ? 10_000 : 1000) + jitter),
    value(RATE, 'filledPercent', 1.25),
    value(RATE, 'backToTopMs', other ? null : 8000),
    value(RATE, 'lipSyncMs', undefined),
  ]);
};

async function session(args: string[], run: RunOne = slower, m = machine()) {
  const out = mkdtempSync(join(tmpdir(), 'compare-test-'));
  const options = parseOptions(['--reference', 'a', '--candidate', 'b', '--steps', RATE, ...args]);
  const recipes = { reference: recipe('livekit'), candidate: recipe('other') };
  const id = () => 'sha256:image';
  let writeNow = () => {};
  const read = (name: string) => readFileSync(join(out, name), 'utf8');
  // The report as it is on disk when the signal arrives: a real process ends soon after.
  let atStop = '';
  const code = await compareServers({
    options,
    recipes,
    identities: { reference: identityOf(recipes.reference, id), candidate: identityOf(recipes.candidate, id) },
    out,
    run: async (request) => {
      const made = await run(request);
      if (m.stopped()) {
        writeNow();
        atStop ||= read('report.md');
      }
      return made;
    },
    machine: m,
    onStop: (write) => (writeNow = write),
  });
  const report = read('report.md');
  const values = JSON.parse(read('values.json')) as { rows: Row[]; pairs: unknown[] };
  const files = readdirSync(out);
  rmSync(out, { recursive: true });
  return { report, values, files, atStop, code };
}

const lineOf = (report: string, start: string) => report.split('\n').find((line) => line.startsWith(start));

describe('the report of a whole session', () => {
  test('says first what was run', async () => {
    const { report, files } = await session([]);
    expect(report.split('\n')[0]).toBe('# Chrome only (Chrome 154), 640x360, 3 people');
    expect(report).toContain('Finished: 7 of 7 pairs run, 7 count.');
    expect(report).toContain('recipe sha256');
    expect(files.sort()).toEqual(['report.md', 'values.json']);
  });

  test('judges each metric with the noise of the reference', async () => {
    const { report } = await session([]);
    expect(lineOf(report, `| ${RATE} | ana sees ben | frozen time, ms |`)).toBe(
      `| ${RATE} | ana sees ben | frozen time, ms | 1000 | 10000 | 9000 | 4000 | 9000 to 9000 | 300 | worse |`,
    );
    expect(lineOf(report, `| ${RATE} | ana sees ben | filled-in sound, % |`)).toContain('| 1.3 | 1.3 | 0.0 | 2 | 0.0 to 0.0 | 0.0 | not worse |');
  });

  test('says in how many pairs neither server gave a value, and does not count them', async () => {
    const never = (pairs: number, args: string[] = []) => session(args, async ({ out }) => {
      const no = Number(/^main-(\d+)/.exec(basename(dirname(out)))?.[1] ?? Infinity);
      return result([value(RATE, 'backToTopMs', no <= pairs ? null : 8000)]);
    });
    const line = (report: string) => lineOf(report, `| ${RATE} | ana sees ben | back to top`);
    const all = await never(5);
    expect(line(all.report)).toBe(
      `| ${RATE} | ana sees ben | back to top layer, ms (never on both sides in 5 pairs) | never | never | none | 5000 | none | 0 | can not be told |`,
    );
    expect(all.report.split('\n')[2]!).toStartWith('0 rows not worse, 0 worse, 1 open. This is not a pass.');
    expect(line((await never(1)).report)).toContain('(never on both sides in 1 pair) | 8000 | 8000 | 0 | 5000 | 0 to 0 | 0 | can not be told |');
    expect(line((await never(1, ['--pairs', '6'])).report)).toContain('(never on both sides in 1 pair) | 8000 | 8000 | 0 | 5000 | 0 to 0 | 0 | not worse |');
    expect((await never(0)).report.includes('on both sides')).toBe(false);
  });

  test('shows on which side of its limit a difference lies', async () => {
    const by = (more: number): RunOne => async ({ recipe: server }) =>
      result([value(RATE, 'frozenMs', server.name === 'other' ? 1000 + more : 1000)]);
    const line = async (more: number) => lineOf((await session([], by(more))).report, `| ${RATE} | ana sees ben | frozen`);
    expect(await line(4000.4)).toContain('| 1000 | 5000 | 4000.4 | 4000 | 4000.4 to 4000.4 | 0 | worse |');
    expect(await line(3999.6)).toContain('| 1000 | 5000 | 4000 | 4000 | 4000 to 4000 | 0 | not worse |');
  });

  test('never shows a value that is no number, and never takes it for "never"', async () => {
    const run: RunOne = async () => result([value(RATE, 'frozenMs', Number.NaN)]);
    const { report, values } = await session([], run);
    expect(lineOf(report, `| ${RATE} | ana sees ben | frozen`)).toContain('| not measured | not measured | not measured | 4000 | none | none | not measured |');
    expect(report.includes('NaN')).toBe(false);
    expect(values.rows[0]!.values[0]!.reference).toBe(undefined);
  });

  test('lets nothing pass when the browsers of the candidate alone were short of CPU three times more often', async () => {
    // Seven pairs, so that five still count after the ones that are thrown away.
    const shortFor = (tries: string[], name: string): RunOne => async (request) => {
      const { recipe: server, out } = request;
      const short = basename(out) === name && tries.includes(basename(dirname(out)));
      const worse = value(RATE, 'frozenMs', server.name === 'other' ? 10_000 : 1000);
      return result([worse, value(RATE, 'goneMs', 100)], short ? { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms' }] } : {});
    };
    const three = ['main-1', 'main-1-again1', 'main-1-again2'];
    const { report, values } = await session(['--pairs', '7'], shortFor(three, 'b'));
    expect(report.split('\n')[2]).toBe(
      '0 rows not worse, 1 worse, 1 open. This is not a pass. The session can not be told: in 3 tries only the browsers of the candidate had too little CPU, in 0 only those of the reference. In 0 more the sound of the candidate\'s side paused for longer, in 0 that of the reference\'s side.',
    );
    expect(lineOf(report, `| ${RATE} | ana sees ben | sound gone`)).toContain('| can not be told |');
    expect(lineOf(report, `| ${RATE} | ana sees ben | frozen`)).toContain('| worse |');
    expect(values.rows.map((row) => row.verdict!.outcome).sort()).toEqual(['can-not-tell', 'worse']);

    for (const run of [shortFor(three.slice(1), 'b'), shortFor(three, 'a')]) {
      expect((await session(['--pairs', '7'], run)).report.split('\n')[2]).toBe('1 rows not worse, 1 worse, 0 open. This is not a pass.');
    }
  });

  test('lets nothing pass when the browsers of the candidate lost three more tries to pauses or to CPU', async () => {
    type Lost = 'load' | 'pause';
    // 400 ms on two tracks against 700 on a third: the sum says who paused longer, not the worst track.
    const heard = (who: string, pausedMs: number) => ({ label: RATE, step: RATE, who, pausedMs, sources: 'agrees' as const });
    const lost = (name: string, ...causes: Lost[]): RunOne => async ({ recipe: server, out }) => {
      const cause = causes[['main-1', 'main-1-again1', 'main-1-again2'].indexOf(basename(dirname(out)))];
      const mine = basename(out) === name;
      return result([value(RATE, 'frozenMs', server.name === 'other' ? 10_000 : 1000), value(RATE, 'goneMs', 100)], {
        ...(cause === 'load' && mine ? { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms' }] } : {}),
        sound: cause === 'pause' ? [heard('ana sees ben', mine ? 600 : 0), heard('ben sees ana', mine ? 600 : 0), heard('ana sees cleo', mine ? 0 : 700)] : [],
      });
    };
    const first = (report: string) => report.split('\n')[2];
    const doubt = (cpu: number, pauses: number) => `0 rows not worse, 1 worse, 1 open. This is not a pass. The session can not be told: in ${cpu} tries only the browsers of the candidate had too little CPU, in 0 only those of the reference. In ${pauses} more the sound of the candidate's side paused for longer, in 0 that of the reference's side.`;
    const { report } = await session(['--pairs', '7'], lost('b', 'pause', 'pause', 'pause'));
    expect(first(report)).toBe(doubt(0, 3));
    expect(lineOf(report, `| ${RATE} | ana sees ben | sound gone`)).toContain('| can not be told |');
    expect(lineOf(report, `| ${RATE} | ana sees ben | frozen`)).toContain('| worse |');
    expect(report).toContain("For uneven pauses: 3, longer on the reference's side: 0, on the candidate's: 3.");
    expect(report).toContain('| P1, try 2 | both | longer: candidate | the sound devices paused unevenly');
    expect(first((await session(['--pairs', '7'], lost('b', 'load', 'pause', 'load'))).report)).toBe(doubt(2, 1));

    for (const run of [lost('b', 'pause', 'pause'), lost('a', 'pause', 'pause', 'pause')]) {
      expect(first((await session(['--pairs', '7'], run)).report)).toBe('1 rows not worse, 1 worse, 0 open. This is not a pass.');
    }
  });

  test('says near the top what each server used, as the median of the runs that count', async () => {
    const run: RunOne = async ({ recipe: server, out }) => {
      const first = basename(dirname(out)) === 'main-1';
      const candidate = use({ cpuSeconds: first ? 45 : 30, share: first ? 0.375 : 0.25, throttledShare: 0.01 });
      return result([], {
        server: server.name === 'other' ? candidate : use({}),
        // This try is thrown away, so its 45 s are not in the median.
        ...(first ? { valid: false, reasons: [{ kind: 'rig', text: 'x' }] } : {}),
      });
    };
    const top = (await session(['--pairs', '3'], run)).report.split('## Result')[0]!;
    expect(top).toContain('CPU of the reference: 5.0 s per minute of the run, 8% of its part, 0.0% of its periods throttled (median, runs that count: 7).');
    expect(top).toContain('CPU of the candidate: 15.0 s per minute of the run, 25% of its part, 1.0% of its periods throttled (median, runs that count: 3).');
    expect(top).toContain('The part of a server is 1 of the 4 cores of its side, for itself alone.');
    expect(top.includes('at the limit')).toBe(false);
  });

  test('names a server at the limit of its CPU, and voids nothing for it', async () => {
    const other = (more: Partial<ServerUse>): RunOne => async ({ recipe: server }) =>
      result([], { server: use(server.name === 'other' ? more : {}) });
    const top = async (more: Partial<ServerUse>) => (await session([], other(more))).report.split('## Result')[0]!;
    const full = await top({ busiest: { label: RATE, share: 0.9 } });
    expect(full).toContain('The candidate was at the limit of its CPU in 5 of 5 runs: up to 90% of its part (rate400), up to 0.0% of its periods throttled.');
    expect(full).toContain('Finished: 7 of 7 pairs run, 7 count.');
    expect(await top({ throttledShare: 0.051 })).toContain('The candidate was at the limit of its CPU');
    expect((await top({ throttledShare: 0.05, busiest: { label: RATE, share: 0.89 } })).includes('at the limit')).toBe(false);
  });

  test('says first that a server did not start in any try, and that this is no pass', async () => {
    const dead = (names: string[], more: Partial<RunResult>, alive = 'none'): RunOne => async ({ recipe: server, out }) =>
      names.includes(server.name) && basename(dirname(out)) !== alive
        ? result([value(RATE, 'frozenMs', null)], { serverStarted: false, ...more })
        : result([value(RATE, 'frozenMs', 1000)]);
    // It never answered, which voids the pair, or it stopped by itself, which does not.
    const silent: Partial<RunResult> = { valid: false, reasons: [{ kind: 'rig', text: 'the start of the server took longer than 20 s' }] };
    const never = await session([], dead(['other'], silent));
    expect(never.report.split('\n')[0]!.startsWith('# The candidate other did not start in any of 7 tries. This is not a pass. Chrome only')).toBe(true);
    expect(never.code).toBe(1);
    const quick = (await session(['--quick'], dead(['other'], silent))).report;
    expect(quick.split('## Result')[1]).toContain('The candidate other did not start in any of 3 tries. This is not a pass.');
    expect(quick.includes('No pair counts yet')).toBe(false);

    const stopped = await session([], dead(['other'], {}));
    expect(stopped.report.split('\n')[0]).toContain('did not start in any of 5 tries');
    expect(stopped.code).toBe(1);

    // Neither gave anything, so nothing can be told, and that must not read as a pass.
    const both = await session([], dead(['livekit', 'other'], {}));
    expect(both.report.split('\n')[0]).toContain('The reference livekit did not start in any of 9 tries.');
    expect(both.report.split('\n')[2]).toBe('0 rows not worse, 0 worse, 1 open. This is not a pass.');

    const once = await session([], dead(['other'], {}, 'main-3'));
    expect(once.report.split('\n')[0]).toBe('# Chrome only (Chrome 154), 640x360, 3 people');
    expect(once.code).toBe(0);
  });

  test('fails for one confirmed wrong person on the side of the candidate, also in a void try', async () => {
    const stranger = (more: Partial<Stranger> = {}): Stranger => ({
      t: Date.UTC(2026, 0, 2, 3, 4, 5, 678), saw: 9, length: 3, confirmed: true, viewer: 'ana', from: 'ben', what: 'picture', ...more,
    });
    const at = (place: string, strangers: Stranger[], more: Partial<RunResult> = {}): RunOne => async ({ out }) =>
      result([value(RATE, 'frozenMs', 1000)], `${basename(dirname(out))}/${basename(out)}` === place ? { strangers, ...more } : {});
    const voided: Partial<RunResult> = { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms' }] };

    for (const [args, first] of [[[], '# FAIL: '], [['--quick'], '# FAIL: ']] as const) {
      const { report, code } = await session([...args], at('main-1/b', [stranger()], voided));
      expect(report.split('\n')[0]!.startsWith(`${first}the picture or the sound of a wrong person on the candidate's side, 1 times.`)).toBe(true);
      expect(report).toContain('| P1 | candidate | other | 2026-01-02T03:04:05.678Z: ana sees ben, but got person 9, pictures in a row: 3 |');
      expect(code).toBe(1);
    }

    for (const place of ['main-2/a', 'noise-1/b']) {
      const doubt = await session([], at(place, [stranger({ what: 'sound', length: 5 })]));
      expect(doubt.report.split('\n')[0]).toContain("on the reference's side, 1 times: the instrument or the reference is in doubt. This is not a pass.");
      expect(doubt.report.split('\n')[2]).toBe('1 rows not worse, 0 worse, 0 open. This is not a pass.');
      expect(doubt.code).toBe(1);
    }

    const short = await session([], at('main-2/b', [stranger({ length: 2, confirmed: false }), stranger({ what: 'sound', length: 4, confirmed: false })]));
    expect(short.report.split('\n')[0]).toBe('# Chrome only (Chrome 154), 640x360, 3 people');
    expect(short.report.split('\n')[2]).toBe('1 rows not worse, 0 worse, 0 open.');
    expect(short.code).toBe(0);
    expect(short.report).toContain("On the reference's side: 0. On the candidate's: 2.");
    expect(short.report).toContain('| P2 | candidate | 2026-01-02T03:04:05.678Z: ana hears ben, but got person 9, tones in a row: 4 |');
  });

  test('has the CPU of both servers next to that of the browsers', async () => {
    const run: RunOne = async ({ recipe: server }) =>
      result([], { server: server.name === 'other' ? null : use({ cpuSeconds: 8.2, throttledShare: 0.25 }) });
    const { report } = await session(['--quick'], run);
    expect(lineOf(report, '| pair | cores |')).toContain('| server of the reference | server of the other side |');
    expect(lineOf(report, '| P1 | 0-3 / 4-7 |')).toContain('| 8 s, 25.0% throttled | not measured |');
  });

  test('counts the rows in its first lines, and reads an open row as no pass', async () => {
    const head = (report: string) => report.split('\n').slice(0, 5).join('\n');
    const { report } = await session([]);
    expect(head(report)).toContain('1 rows not worse, 2 worse, 1 open. This is not a pass.');

    const same = (lip: number | undefined): RunOne => async () =>
      result([value(RATE, 'frozenMs', 1000), value(RATE, 'lipSyncMs', lip)]);
    expect(head((await session([], same(10))).report)).toContain('2 rows not worse, 0 worse, 0 open.\n');
    const unmeasured = (await session([], same(undefined))).report;
    expect(head(unmeasured)).toContain('1 rows not worse, 0 worse, 1 open. This is not a pass.');
    expect(lineOf(unmeasured, `| ${RATE} | ana sees ben | lip sync, ms |`)).toContain('| none | not measured |');

    const broken: RunOne = async () => result([], { valid: false, reasons: [{ kind: 'load', text: 'x' }] });
    expect(head((await session([], broken)).report)).toContain('0 rows not worse, 0 worse, 0 open. This is not a pass.');
  });

  test('says in the table itself whether the session passes', async () => {
    const heading = (report: string) => lineOf(report, '| step | who | metric | reference | candidate | difference |')!.split(' | ').at(-1);
    const [short, long] = ['outcome |', 'outcome (the session is not a pass) |'];
    const same: RunOne = async () => result([value(RATE, 'frozenMs', 1000)]);
    expect(heading((await session([], same)).report)).toBe(short);
    // One open row.
    expect(heading((await session([], async () => result([value(RATE, 'frozenMs', 1000), value(RATE, 'lipSyncMs', undefined)]))).report)).toBe(long);
    const stranger: Stranger = { t: 0, saw: 9, length: 3, confirmed: true, viewer: 'ana', from: 'ben', what: 'picture' };
    const wrong = await session([], async ({ recipe: { name } }) => result([value(RATE, 'frozenMs', 1000)], { strangers: name === 'other' ? [stranger] : [] }));
    expect(heading(wrong.report)).toBe(long);
    expect(lineOf(wrong.report, `| ${RATE} | ana sees ben | frozen`)).toContain('| not worse |');
    const m = machine();
    let calls = 0;
    const cut = await session(['--pairs', '6'], async (request) => {
      if (++calls === 15) m.stop();
      return same(request);
    }, m);
    // Five main pairs are there and all rows are fine, but the session is not finished.
    expect(cut.report).toContain('1 rows not worse, 0 worse, 0 open. This is not a pass.');
    expect(heading(cut.report)).toBe(long);
  });

  test('says above the table where the loss could not be checked, for the pairs that count', async () => {
    const at = (places: string[], more: Partial<RunResult> = {}): RunOne => async ({ out }) =>
      result([value(RATE, 'frozenMs', 1000)], places.includes(`${basename(dirname(out))}/${basename(out)}`)
        ? { lossNotChecked: [{ label: 'loss10', direction: 'up', packets: 10, lost: 0.4 }, { label: 'jitter', direction: 'down', packets: 0, lost: null }], ...more }
        : {});
    const said = ({ report }: { report: string }) =>
      report.split('## Result')[1]!.split('| step |')[0]!.split('\n').filter((line) => line.includes('Loss not checked'));
    const lines = (name: string) => [
      `- Loss not checked, too few packets: ${name}, loss10 up, 10 packets, 40% lost.`,
      `- Loss not checked, too few packets: ${name}, jitter down, 0 packets.`,
    ];
    expect(said(await session([], at(['main-2/b', 'noise-1/b'])))).toEqual([...lines('P2 candidate'), ...lines('N1 second reference')]);
    expect(said(await session(['--quick'], at(['main-1/a'])))).toEqual(lines('P1 reference'));
    const voided = await session([], at(['main-1/b'], { valid: false, reasons: [{ kind: 'rig', text: 'x' }] }));
    const clean = await session([], at([]));
    for (const { report } of [voided, clean]) expect(report.includes('Loss not checked')).toBe(false);
  });

  test('judges stretched sound where the sound gone has a limit, and only shows it elsewhere', async () => {
    const row = async (label: string, more: number) => {
      const run: RunOne = async ({ recipe: { name } }) => result([value(label, 'stretchedMs', name === 'other' ? 100 + more : 100)]);
      return lineOf((await session(['--steps', 'loss10'], run)).report, `| ${label} | ana sees ben | stretched sound, ms |`);
    };
    expect(await row('loss10', 501)).toContain('| 100 | 601 | 501 | 500 | 501 to 501 | 0 | worse |');
    expect(await row('loss10', 500)).toContain('| 100 | 600 | 500 | 500 | 500 to 500 | 0 | not worse |');
    expect(await row('clean', 501)).toContain('| 100 | 601 | 501 | none | none | none | not judged |');
  });

  test('leaves a row between the limit and the spread of the reference open, and says so at the top', async () => {
    // The candidate is 50 ms further from zero, and the reference once 60 ms from itself.
    const run = (again: number): RunOne => async ({ out, recipe: server }) => {
      const second = basename(dirname(out)).startsWith('noise') && basename(out) === 'b';
      return result([{ ...value(RATE, 'lipSyncMs', server.name === 'other' ? 60 : second ? again : 10), who: 'ben sees cleo' }]);
    };
    const row = `| ${RATE} | ben sees cleo | lip sync, ms |`;
    const open = (await session([], run(70))).report;
    expect(lineOf(open, row)).toContain('| 50 | 40 | 50 to 50 | 60 | can not be told |');
    expect(open.split('\n')[2]).toBe('0 rows not worse, 0 worse, 1 open. This is not a pass.');
    const told = (await session([], run(15))).report;
    expect(lineOf(told, row)).toContain('| 50 | 40 | 50 to 50 | 5 | worse |');
    expect(told.split('\n')[2]).toBe('0 rows not worse, 1 worse, 0 open. This is not a pass.');
  });

  test('judges lip sync on a rate step only for streams that stay off the slow link', async () => {
    const run: RunOne = async ({ recipe: server }) => {
      const late = server.name === 'other' ? 200 : 10;
      return result([
        { ...value(RATE, 'lipSyncMs', late), slowLink: true },
        { ...value(RATE, 'lipSyncMs', late), who: 'ben sees cleo' },
      ]);
    };
    const { report } = await session([], run);
    expect(lineOf(report, `| ${RATE} | ana sees ben | lip sync, ms |`)).toContain('| 10 | 200 | 190 | none | none | none | not judged |');
    expect(lineOf(report, `| ${RATE} | ben sees cleo | lip sync, ms |`)).toContain('| 190 | 40 | 190 to 190 | 0 | worse |');
  });

  test('lists for a look the slow streams that are more than twice as far off, also in a quick run', async () => {
    const run: RunOne = async ({ recipe: server }) => {
      const other = server.name === 'other';
      const slow = (who: string, reference: number, candidate: number) => ({
        ...value(RATE, 'lipSyncMs', other ? candidate : reference),
        who,
        slowLink: true,
      });
      return result([
        slow('ana sees ben', -100, -250),
        slow('ben sees ana', 100, -200),
        { ...value(RATE, 'lipSyncMs', other ? 500 : 10), who: 'ben sees cleo' },
      ]);
    };
    for (const args of [[], ['--quick']]) {
      const { report } = await session(args, run);
      const section = report.split('## Look at this')[1]!.split('\n## ')[0]!;
      expect(section.split('\n').filter((line) => line.startsWith('- '))).toEqual([
        '- rate400, ana sees ben: candidate 250 ms from zero, reference 100 ms',
      ]);
    }
    // Without a slow stream there is nothing to list.
    expect((await session([])).report.includes('## Look at this')).toBe(false);
  });

  test('prints never and not measured instead of leaving a cell empty', async () => {
    const { report } = await session([]);
    expect(lineOf(report, `| ${RATE} | ana sees ben | back to top layer, ms |`)).toContain('| 8000 | never |');
    expect(lineOf(report, `| ${RATE} | ana sees ben | lip sync, ms |`)).toContain('| not measured | not measured |');
    expect(report.includes('|  |')).toBe(false);
  });

  test('lists void pairs with side, server and reason, and leaves them out of the numbers', async () => {
    const run: RunOne = async (request) =>
      basename(dirname(request.out)) === 'main-1' && basename(request.out) === 'b'
        ? result([value(RATE, 'frozenMs', 99_999)], { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms | twice' }] })
        : slower(request);
    const { report, values } = await session([], run);
    expect(report).toContain('| P1 | candidate | other | ana: stalled 300 ms \\| twice |');
    expect(report).toContain('Pairs voided by a reference side: 0. By the candidate: 1. For uneven pauses: 0, longer on the reference\'s side: 0, on the candidate\'s: 0.');
    expect(report).toContain('Finished: 7 of 7 pairs run, 7 count.');
    expect(values.pairs).toHaveLength(8);
    expect(values.rows.find((r) => r.metric === 'frozenMs')!.values).toHaveLength(7);
  });

  test('of a quick run has no verdict anywhere', async () => {
    const { report, values } = await session(['--quick']);
    expect(report.split('\n')[0]).toBe('# No verdict, quick run. Chrome only (Chrome 154), 640x360, 3 people');
    expect(lineOf(report, `| ${RATE} | ana sees ben | frozen time, ms |`)).toBe(
      `| ${RATE} | ana sees ben | frozen time, ms | 1000 | 10000 | 9000 | 4000 |`,
    );
    for (const word of ['worse', 'can not be told', 'outcome']) expect(report.includes(word)).toBe(false);
    expect(values.rows.some((row) => row.verdict !== undefined)).toBe(false);
  });

  test('of a session that was cut holds the finished pairs', async () => {
    const m = machine();
    let calls = 0;
    const { atStop, values } = await session(
      [],
      async (request) => {
        if (++calls === 5) m.stop();
        return slower(request);
      },
      m,
    );
    expect(atStop).toContain('Interrupted: 2 of 7 pairs run, 2 count.');
    expect(values.pairs).toHaveLength(2);
  });
});
