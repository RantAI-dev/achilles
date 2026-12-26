/** Reads the folder of a session into `values.json` and `report.md`. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Identity } from '../compare/identity.ts';
import { readEvents } from '../run/events.ts';
import type { BrowserKind } from '../types.ts';
import type { SideRun } from './drive.ts';
import { exitCode, rowsOf, words, type Pair, type Role, type Row } from './judge.ts';
import { caseEvents, valuesOf, voidReasons, type CaseId, type Value } from './values.ts';

export interface Meta {
  browser: BrowserKind;
  pairs: number;
  cases: CaseId[];
  servers: Record<Role, Identity>;
}

export const sideFolder = (out: string, pair: number, role: Role) => join(out, `pair${pair}-${role}`);

/**
 * What a side gave, and the side with the void reasons of each run: those stored with it and those worked
 * out now, each once. The last try of a case counts, and gives no value when that one is void.
 */
export function sideValues(side: SideRun, events: Parameters<typeof caseEvents>[0], name?: string): { side: SideRun; values: Pair[Role] } {
  const judged = side.runs.map((run) => {
    const own = caseEvents(events, run);
    return { own, run: { ...run, void: [...new Set([...run.void, ...voidReasons(own, run, name)])] } };
  });
  const last = new Map<CaseId, (typeof judged)[number]>(judged.map((each) => [each.run.id, each]));
  const values = Object.fromEntries([...last].map(([id, { run, own: heard }]) => {
    const found = valuesOf(heard, run);
    if (run.void.length === 0) return [id, found];
    const none = { missing: `${run.attempt > 1 ? 'void twice' : 'void'}: ${run.void.join('; ')}` };
    const own = Object.fromEntries(Object.keys(found.own).map((name) => [name, none]));
    return [id, { own, others: { frozen: none, gone: none }, lost: found.lost }];
  }));
  return { side: { ...side, runs: judged.map(({ run }) => run) }, values };
}

export function shown(value: Value | string): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'never';
  if (typeof value === 'object') return `not measured (${value.missing})`;
  return String(Math.round(value * 10) / 10);
}

const table = (head: string[], body: string[][]) =>
  [head, head.map(() => '---'), ...body].map((cells) => `| ${cells.map((c) => c.replaceAll('|', '/')).join(' | ')} |`);

export function markdown(meta: Meta, rows: readonly Row[], sides: { name: string; side: SideRun }[]): string {
  const runs = sides.flatMap(({ side }) => side.runs);
  const load = (id: CaseId) => {
    const all = runs.filter((run) => run.id === id).map((run) => run.load);
    return all.length ? `${Math.min(...all).toFixed(1)} to ${Math.max(...all).toFixed(1)}` : 'not run';
  };
  // A server without a program of its own is its image.
  const name = ({ name, binarySha256, imageId }: Identity) =>
    `${name} (${binarySha256 ? `program sha256 ${binarySha256}` : `image ${imageId ?? 'unknown'}`})`;
  const diff = (d: number | undefined) => (d === undefined ? '-' : Number.isFinite(d) ? shown(d) : d > 0 ? 'never' : '-never');
  return [
    `# A slow way up, ${meta.browser} sending, ${meta.pairs} ${meta.pairs === 1 ? 'pair' : 'pairs'}`,
    '',
    `- reference: ${name(meta.servers.reference)}`,
    `- candidate: ${name(meta.servers.candidate)}`,
    '',
    'Times in ms, filled share in percent. The viewer with the worse value counts.',
    '',
    ...table(
      ['case', 'row', 'reference', 'candidate', 'candidate minus reference', 'limit', 'outcome', 'load'],
      rows.map((r) => [r.case, r.name, shown(r.reference), shown(r.candidate), r.reference === null && r.candidate === null ? 'both never' : diff(r.diff), String(r.limit), words(r, meta.pairs), load(r.case)]),
    ),
    '',
    '## Runs',
    '',
    ...sides.flatMap(({ name, side }) => [
      ...(side.failed ? [`- ${name}: ended early: ${side.failed}`] : []),
      ...(side.finished === false ? [`- ${name}: did not finish`] : []),
      ...(side.finished === undefined ? [`- ${name}: can not be told whether it finished`] : []),
      ...side.runs.map((run) => {
        const notes = run.void.map((r) => `VOID ${r}`);
        return `- ${name}, case ${run.id} try ${run.attempt}, load ${run.load.toFixed(1)}: ${notes.join('; ') || 'counts'}`;
      }),
    ]),
    '',
  ].join('\n');
}

/** Returns the exit code of the session. */
export function writeReport(out: string): 0 | 1 | 2 {
  const meta = JSON.parse(readFileSync(join(out, 'session.json'), 'utf8')) as Meta;
  const sides: { name: string; side: SideRun }[] = [];
  const pairs = Array.from({ length: meta.pairs }, (_, i) => {
    const read = (role: Role) => {
      const folder = sideFolder(out, i + 1, role);
      const path = join(folder, 'cases.json');
      if (!existsSync(path)) return {};
      const { side, values } = sideValues(JSON.parse(readFileSync(path, 'utf8')) as SideRun, readEvents(folder), basename(folder));
      sides.push({ name: `pair ${i + 1} ${role}`, side });
      return values;
    };
    return { reference: read('reference'), candidate: read('candidate') };
  });
  const rows = rowsOf(pairs, meta.cases);
  // Without `finished` a cut-off side looks like a whole one, so nothing is said of the rows.
  const untold = sides.some(({ side }) => side.failed === null && side.finished === undefined);
  const code = untold ? 2 : exitCode(rows, sides.some(({ side }) => side.failed !== null || side.finished === false));
  // JSON has no infinity: a difference to "never" is written as words.
  const finite = (_: string, v: unknown) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v);
  writeFileSync(join(out, 'values.json'), `${JSON.stringify({ meta, pairs, rows, exit: code }, finite, 2)}\n`);
  writeFileSync(join(out, 'report.md'), markdown(meta, rows, sides));
  return code;
}
