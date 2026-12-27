/** The verdict and the text of a scan. */
import type { Findings, Hit, ObjectResult } from './findings';
import type { Range } from './inputs';
import { limits } from './limits';

export type Verdict = 'CLEAN' | 'FOUND' | 'NOT PROVEN';

export interface Outcome {
  verdict: Verdict;
  /** 0, 1 or 2 for the three verdicts; with expected ranges, 0 only when both marks fill them. */
  exit: 0 | 1 | 2;
  report: string;
}

const WINDOW_S = 5;
const LISTED = 40;
const PROBLEMS = 200;

/** Stretches longer than 5 s of the range without the mark, and the whole range when it has none. */
export function gaps(range: Range, hits: Hit[], what: 'magenta' | 'tone'): [number, number][] {
  const window = range.clock === 'log' ? WINDOW_S * 1_000_000 : WINDOW_S;
  const times = hits
    .filter((h) => h.what === what)
    .map((h) => (range.clock === 'log' ? h.us : h.second))
    .filter((t): t is number => t !== null && t >= range.from && t <= range.to)
    .sort((a, b) => a - b);
  if (times.length === 0) return [[range.from, range.to]];
  const edges = [range.from, ...times, range.to];
  return edges.slice(1).flatMap((t, i): [number, number][] => (t - edges[i]! > window ? [[edges[i]!, t]] : []));
}

const clock = (t: number, range: Range): string => (range.clock === 'log' ? new Date(t / 1000).toISOString() : `${t.toFixed(2)} s`);

function when(hit: Hit): string {
  if (hit.us !== null) return ` at ${new Date(hit.us / 1000).toISOString()}`;
  return hit.second !== null ? ` at ${hit.second.toFixed(2)} s` : '';
}

const GROUPS: [string, ObjectResult['row']][] = [
  ['logs with a database row', 'row'],
  ['logs without a database row', 'no row'],
  ['logs, rows not given', 'rows not given'],
  ['other objects', ''],
];

function listHits(out: string[], hits: Hit[]): void {
  for (const may of [false, true]) {
    for (const what of ['magenta', 'tone', 'text', 'time'] as const) {
      const of = hits.filter((h) => h.what === what && h.may === may);
      const label = may ? `${what} where it may be` : what;
      for (const h of of.slice(0, LISTED)) out.push(`  ${label}  ${h.object}  ${h.detail}${when(h)}`);
      if (of.length > LISTED) out.push(`  ${label}  and ${of.length - LISTED} more`);
    }
  }
}

const line = (o: ObjectResult): string =>
  `${o.name}  ${o.size} B  ${o.kind}${o.row ? `, ${o.row}` : ''}  checked: ${o.checked.join(', ') || 'nothing'}`;

/** `allowLoss` takes pictures behind a loss mark for what they are; without it they forbid a clean result. */
export function judge(findings: Findings, expect: Range[], allowLoss = false): Outcome {
  const { objects, hits, problems, behindLoss } = findings;
  const out: string[] = objects.map(line);
  const pictures = objects.reduce((sum, o) => sum + o.pictures, 0);
  const sounds = objects.reduce((sum, o) => sum + o.sounds, 0);
  const without = objects.filter((o) => o.row === 'no row').length;
  out.push('', `${objects.length} objects (${without} without a row), ${pictures} pictures and ${sounds} sound packets or streams decoded`);
  if (objects.some((o) => o.row === 'rows not given')) out.push('no rows given: rules 1 and 15 not checked');

  if (findings.timesNotJudged) out.push('times not judged: whether each person was allowed at the time of their records was not checked');

  const all = [...problems];
  if (objects.length === 0) all.push({ object: '-', why: 'nothing was scanned' });
  else if (pictures + sounds === 0) all.push({ object: '-', why: 'no picture and no sound was decoded' });

  const lost = [...behindLoss.values()].reduce((sum, count) => sum + count, 0);
  if (lost > 0 && !allowLoss) all.push({ object: '-', why: `${lost} pictures from a loss mark to the next keyframe prove nothing; --allow-loss accepts that` });

  const rowOf = new Map(objects.map((o) => [o.name, o.row]));
  const against = hits.filter((h) => !h.may);
  for (const [title, row] of GROUPS) {
    const of = hits.filter((h) => (rowOf.get(h.object) ?? '') === row);
    const count = objects.filter((o) => o.row === row).length;
    if (count === 0) continue;
    out.push('', `${title}: ${count}, hits against: ${of.filter((h) => !h.may).length}`);
    listHits(out, of);
  }
  if (findings.short.length > 0) {
    out.push('', `shorter than 4 characters, so sought only as a whole word in object names and JSON fields, not in media bytes: string ${findings.short.join(', ')} of the list`);
  }
  if (lost > 0) {
    out.push('', `${lost} pictures from a loss mark to the next keyframe, searched on a picture that may be the wrong one:`);
    for (const [object, count] of behindLoss) out.push(`  ${object}  ${count}`);
  }
  if (all.length > 0) out.push('', `${all.length} problems:`, ...all.slice(0, PROBLEMS).map((p) => `  ${p.object}  ${p.why}`));
  if (all.length > PROBLEMS) out.push(`  and ${all.length - PROBLEMS} more`);

  const done = (verdict: Verdict, exit: Outcome['exit']): Outcome => ({ verdict, exit, report: `${[...out, '', limits(lost), '', verdict].join('\n')}\n` });
  if (expect.length === 0) {
    if (against.length > 0) return done('FOUND', 1);
    return all.length > 0 ? done('NOT PROVEN', 2) : done('CLEAN', 0);
  }

  // A run that has to find the marks: nothing found is the failure, and part of them proves nothing.
  if (hits.length === 0 && all.length === 0) return done('CLEAN', 1);
  let filled = true;
  for (const range of expect) {
    for (const what of ['magenta', 'tone'] as const) {
      const missing = gaps(range, hits, what);
      if (missing.length === 0) out.push('', `${what}: in every ${WINDOW_S} s of ${range.text}`);
      for (const [from, to] of missing) out.push('', `${what}: missing from ${clock(from, range)} to ${clock(to, range)}`);
      filled &&= missing.length === 0;
    }
  }
  // A forbidden string is one too many here as well: the list of such a run leaves out who may be there.
  const sound = filled && all.length === 0 && !hits.some((h) => h.what === 'time' || h.what === 'text');
  return sound ? done('FOUND', 0) : done('NOT PROVEN', 2);
}
