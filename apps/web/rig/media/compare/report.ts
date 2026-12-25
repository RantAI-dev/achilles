/** `report.md` and `values.json` of a session, also of one that is not finished. */
import { redact } from '../driver/redact.ts';
import { isRateStep, limitOf, type Metric, type Verdict } from '../metrics/verdict.ts';
import type { BrowserKind } from '../types.ts';
import { alarms, neverStarted } from './alarms.ts';
import { allocatorLines } from './allocatorSteps.ts';
import { besideLimit } from './besideLimit.ts';
import type { Identity } from './identity.ts';
import { reactionLines } from './lineReaction.ts';
import { inDoubt, lostTries, whyInDoubt, withoutPasses } from './lostTries.ts';
import type { ContainerUse } from './oneRun.ts';
import { type PairValue, type Row, rowsOf } from './rows.ts';
import { pauseLines, sourcesMark } from './pausedSound.ts';
import type { PairRecord } from './session.ts';
import { CORES_PER_SIDE } from './schedule.ts';
import { serverLoadLines } from './serverLoad.ts';
import { strangersAt, strangerText } from './strangers.ts';
import type { FaultStep, TimelinePart } from './timeline.ts';

export interface Meta {
  quick: boolean;
  browser: BrowserKind;
  state: 'running' | 'finished' | 'interrupted';
  timeline: readonly TimelinePart[];
  dropped: readonly FaultStep[];
  /** Pairs of the schedule, without the ones run again. */
  planned: number;
  servers: { reference: Identity; candidate: Identity };
  /** Cores that each server has for itself. */
  serverCores: number;
}

const METRICS: Record<Metric, string> = {
  frozenMs: 'frozen time, ms',
  filledPercent: 'filled-in sound, %',
  goneMs: 'sound gone, ms',
  stretchedMs: 'stretched sound, ms',
  backToTopMs: 'back to top layer, ms',
  backToPictureMs: 'back to picture, ms',
  backToSoundMs: 'back to sound, ms',
  lipSyncMs: 'lip sync, ms',
  lipSyncBackMs: 'lip sync after the slow step, ms',
};
const OUTCOMES = { 'not-worse': 'not worse', worse: 'worse', 'can-not-tell': 'can not be told' } as const;
const outcomeOf = (verdict: Verdict, never: number | undefined): string =>
  verdict.differences.length === 0 && !never ? 'not measured' : OUTCOMES[verdict.outcome];
const SIDES = { main: { a: 'reference', b: 'candidate' }, noise: { a: 'reference', b: 'second reference' } } as const;

/** An empty cell could be read as fine, so every missing value has a word. */
function shown(metric: Metric, value: number | null | undefined): string {
  if (value === null) return 'never';
  if (value === undefined || Number.isNaN(value)) return 'not measured';
  return metric === 'filledPercent' ? value.toFixed(1) : String(Math.round(value));
}

/** A difference, so that the reader sees on which side of the limit it lies. */
function shownBeside(metric: Metric, difference: number | null | undefined, limit: number | undefined): string {
  const text = shown(metric, difference ?? undefined);
  return typeof difference === 'number' && !Number.isNaN(difference) && limit !== undefined ? besideLimit(text, difference, limit) : text;
}

const cell = (text: string): string => redact(text).replaceAll(/\s+/g, ' ').replaceAll('|', '\\|');

function table(head: readonly string[], body: readonly (readonly string[])[]): string[] {
  const line = (cells: readonly string[]) => `| ${cells.map(cell).join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...body.map(line)];
}

const pairName = (kind: PairValue['kind'], no: number) => `${kind === 'main' ? 'P' : 'N'}${no}`;
const sideName = (kind: PairValue['kind'], side: 'a' | 'b') => SIDES[kind][side];
const attemptName = ({ slot, attempt }: PairRecord) =>
  pairName(slot.kind, slot.no) + (attempt > 1 ? `, try ${attempt}` : '');

const countOf = (rows: readonly Row[], outcome: Verdict['outcome']) => rows.filter((row) => row.verdict?.outcome === outcome).length;

function passes(meta: Meta, pairs: readonly PairRecord[], rows: readonly Row[]): boolean {
  const judged = rows.filter((row) => row.verdict).length;
  return alarms(meta, pairs).length === 0 && meta.state === 'finished' && judged > 0 && countOf(rows, 'not-worse') === judged;
}

/** A row that is not "not worse" must never read as passed, so both other kinds are counted up front. */
function countLine(meta: Meta, pairs: readonly PairRecord[], rows: readonly Row[]): string {
  const [notWorse, worse, open] = [countOf(rows, 'not-worse'), countOf(rows, 'worse'), countOf(rows, 'can-not-tell')];
  const lost = lostTries(pairs);
  return `${notWorse} rows not worse, ${worse} worse, ${open} open.${passes(meta, pairs, rows) ? '' : ' This is not a pass.'}${inDoubt(lost) ? whyInDoubt(lost) : ''}`;
}

function headLines(meta: Meta, pairs: readonly PairRecord[], rows: readonly Row[]): string[] {
  const results = pairs.flatMap((pair) => [pair.sides.a.result, pair.sides.b.result]).filter((r) => r !== undefined);
  const first = results[0];
  const browser = meta.browser === 'chrome' ? 'Chrome' : 'Firefox';
  const version = results.find((r) => r.versions.browser)?.versions.browser;
  const what = first
    ? `${browser} only${version ? ` (${version})` : ''}, ${first.size}, ${first.people} people`
    : `${browser} only, picture size and people not known yet`;
  const done = new Set(pairs.map((p) => pairName(p.slot.kind, p.slot.no))).size;
  const counting = pairs.filter((p) => p.voidBecause.length === 0).length;
  const offsets = results.flatMap((r) => (r.loopbackMs === null ? [] : [Math.round(r.loopbackMs)]));
  const state = { running: 'Unfinished, still running', interrupted: 'Interrupted', finished: 'Finished' }[meta.state];
  const steps = meta.timeline.filter((p) => p.step !== 'clean').map((p) => p.step);
  return [
    `# ${[...alarms(meta, pairs).map(cell), ...(meta.quick ? ['No verdict, quick run.'] : []), what].join(' ')}`,
    '',
    ...(meta.quick ? [] : [countLine(meta, pairs, rows), '']),
    ...serverLoadLines(pairs),
    `The part of a server is ${meta.serverCores} of the ${CORES_PER_SIDE} cores of its side, for itself alone.`,
    '',
    `Reference ${meta.servers.reference.name}, candidate ${meta.servers.candidate.name}.`,
    `${state}: ${done} of ${meta.planned} pairs run, ${counting} count.`,
    `Steps: ${steps.join(', ')}.${meta.dropped.length ? ` Dropped for time: ${meta.dropped.join(', ')}.` : ''}`,
    `Lip sync offset of the browser without a server: ${offsets.length ? `${offsets[0]} ms, not subtracted below` : 'not measured'}.`,
  ];
}

const pairsOf = (count: number) => `${count} ${count === 1 ? 'pair' : 'pairs'}`;
const nameOf = ({ label, who, metric, neverOnBoth }: Row, pairs: readonly PairRecord[]): string =>
  METRICS[metric] + (metric === 'goneMs' ? sourcesMark(pairs, label, who) : '') +
  (neverOnBoth ? ` (never on both sides in ${pairsOf(neverOnBoth)})` : '');

function lossLines(pairs: readonly PairRecord[]): string[] {
  const lines = pairs
    .filter((pair) => pair.voidBecause.length === 0)
    .flatMap(({ slot, sides }) =>
      (['a', 'b'] as const).flatMap((name) =>
        (sides[name].result?.lossNotChecked ?? []).map(({ label, direction, packets, lost }) => {
          const share = lost === null ? '' : `, ${Math.round(lost * 100)}% lost`;
          return `- Loss not checked, too few packets: ${pairName(slot.kind, slot.no)} ${SIDES[slot.kind][name]}, ${label} ${direction}, ${packets} packets${share}.`;
        }),
      ),
    );
  return lines.length ? [...lines, ''] : [];
}

function resultLines(meta: Meta, pairs: readonly PairRecord[], rows: readonly Row[]): string[] {
  const head = ['step', 'who', 'metric', 'reference', 'candidate', 'difference', 'limit'];
  // Somebody who reads only the table must not take its good rows for a pass.
  if (!meta.quick) head.push('range', 'noise', passes(meta, pairs, rows) ? 'outcome' : 'outcome (the session is not a pass)');
  const body = rows.map((row) => {
    // In a quick run the difference and the limit are shown, and nothing is judged.
    const { verdict } = row;
    const limit = verdict?.limit ?? limitOf(row.step, row.metric, row.slowLink);
    const line = [
      row.label,
      row.who,
      nameOf(row, pairs),
      shown(row.metric, row.referenceMedian),
      shown(row.metric, row.candidateMedian),
      row.neverOnBoth && typeof row.difference !== 'number' ? 'none' : shownBeside(row.metric, row.difference, limit),
      limit === undefined ? 'none' : String(limit),
    ];
    if (!meta.quick) {
      line.push(
        verdict?.differences.length
          ? [Math.min(...verdict.differences), Math.max(...verdict.differences)].map((d) => shownBeside(row.metric, d, limit)).join(' to ')
          : 'none',
        verdict && verdict.noise !== null ? shown(row.metric, verdict.noise) : 'none',
        verdict ? outcomeOf(verdict, row.neverOnBoth) : 'not judged',
      );
    }
    return line;
  });
  const lines = ['## Result', ''];
  if (!meta.quick) lines.push('Open rows are those that can not be told and those that were not measured.', '');
  lines.push(
    'Difference is candidate minus reference, median over the pairs. For lip sync it is the change of the distance from zero; plus in a single value means the picture is late.',
    '',
    ...lossLines(pairs),
  );
  const absent = neverStarted(meta, pairs).map(cell);
  if (rows.length === 0) return [...lines, ...(absent.length ? absent : ['No pair counts yet.'])];
  return [...lines, ...table(head, body)];
}

function lookLines(rows: readonly Row[]): string[] {
  const slow = rows.filter((row) => row.slowLink && row.metric === 'lipSyncMs' && isRateStep(row.step));
  if (slow.length === 0) return [];
  const found = slow.flatMap(({ label, who, lookAtThis }) =>
    lookAtThis
      ? [`- ${cell(label)}, ${cell(who)}: candidate ${Math.round(lookAtThis.candidate)} ms from zero, reference ${Math.round(lookAtThis.reference)} ms`]
      : [],
  );
  return [
    '## Look at this',
    '',
    'No verdict. Lip sync on the slow link where the median distance from zero of the candidate is more than twice that of the reference.',
    '',
    ...(found.length ? found : ['None.']),
  ];
}

function valueLines(rows: readonly Row[]): string[] {
  const columns = rows[0]?.values.map((v) => pairName(v.kind, v.no)) ?? [];
  if (columns.length === 0) return [];
  const body = rows.map((row) => [
    row.label,
    row.who,
    METRICS[row.metric],
    ...row.values.map((v) => `${shown(row.metric, v.reference)} / ${shown(row.metric, v.candidate)}`),
  ]);
  return [
    '## Every value of the pairs that count',
    '',
    'Reference / candidate. In a noise pair (N) the second value is the reference again.',
    '',
    ...table(['step', 'who', 'metric', ...columns], body),
  ];
}

function faultLines(pairs: readonly PairRecord[]): string[] {
  const voids = pairs.flatMap((pair) =>
    pair.voidBecause.map(({ side, reason, longer }) =>
      side === 'both'
        ? [attemptName(pair), 'both', longer ? `longer: ${SIDES[pair.slot.kind][longer]}` : 'equally long in sum', reason]
        : [attemptName(pair), SIDES[pair.slot.kind][side], pair.sides[side].server, reason],
    ),
  );
  const count = (candidate: boolean, of: 'side' | 'longer') =>
    pairs.filter((p) => p.voidBecause.some((v) => v[of] && v[of] !== 'both' && (p.slot.kind === 'main' && v[of] === 'b') === candidate)).length;
  const uneven = pairs.filter((p) => p.voidBecause.some((v) => v.side === 'both')).length;
  const lines = ['## Void pairs', ''];
  if (voids.length === 0) lines.push('None.');
  else {
    lines.push(
      `Pairs voided by a reference side: ${count(false, 'side')}. By the candidate: ${count(true, 'side')}. ` +
        `For uneven pauses: ${uneven}, longer on the reference's side: ${count(false, 'longer')}, on the candidate's: ${count(true, 'longer')}.`,
      '',
    );
    lines.push(...table(['pair', 'side', 'server', 'reason'], voids));
  }
  const happened = pairs.flatMap((pair) =>
    (['a', 'b'] as const).flatMap((name) => {
      const { result, server } = pair.sides[name];
      const wrong = (result?.strangers ?? []).filter((one) => one.confirmed).map(strangerText);
      const texts = [...(result?.failed ? [`ended early: ${result.failed}`] : []), ...wrong];
      return texts.map((text) => [attemptName(pair), SIDES[pair.slot.kind][name], server, text]);
    }),
  );
  lines.push('', '## Failures and wrong persons', '');
  lines.push(...(happened.length ? table(['pair', 'side', 'server', 'what'], happened) : ['None seen.']));
  return lines;
}

/** Too short to prove anything, and listed so that a pattern can be seen. */
function shortReadingLines(pairs: readonly PairRecord[]): string[] {
  const count = (role: 'reference' | 'candidate') => strangersAt(pairs, role).filter((one) => !one.confirmed).length;
  const body = pairs.flatMap((pair) =>
    (['a', 'b'] as const).flatMap((name) =>
      (pair.sides[name].result?.strangers ?? [])
        .filter((one) => !one.confirmed)
        .map((one) => [attemptName(pair), SIDES[pair.slot.kind][name], strangerText(one)]),
    ),
  );
  return [
    '## Short readings of another person',
    '',
    'One or two pictures, or three or four tones, in a row. Chance makes some of them, and they decide nothing.',
    `On the reference's side: ${count('reference')}. On the candidate's: ${count('candidate')}.`,
    ...(body.length ? ['', ...table(['pair', 'side', 'what'], body)] : []),
  ];
}

function machineLines(pairs: readonly PairRecord[]): string[] {
  const spent = (c: ContainerUse) => `${c.cpuSeconds.toFixed(0)} s, ${(c.throttledShare * 100).toFixed(1)}% throttled`;
  const use = (side: PairRecord['sides']['a']) =>
    Object.entries(side.result?.containers ?? {})
      .map(([name, c]) => `${name} ${spent(c)}`)
      .join('; ') || 'not measured';
  const server = (side: PairRecord['sides']['a']) => (side.result?.server ? spent(side.result.server) : 'not measured');
  const body = pairs.map((pair) => [
    attemptName(pair),
    `${pair.sides.a.cores} / ${pair.sides.b.cores}`,
    SIDES[pair.slot.kind][pair.slot.first],
    `${pair.before.load.toFixed(1)} / ${pair.after.load.toFixed(1)}`,
    `${pair.before.freeMemoryMb} / ${pair.after.freeMemoryMb}`,
    use(pair.sides.a),
    use(pair.sides.b),
    server(pair.sides.a),
    server(pair.sides.b),
  ]);
  const head = [
    'pair', 'cores', 'started first', 'load before / after', 'free MB before / after',
    'browsers of the reference', 'browsers of the other side', 'server of the reference', 'server of the other side',
  ];
  return ['## Machine', '', ...(body.length ? table(head, body) : ['No pair finished.'])];
}

function serverLines(meta: Meta, pairs: readonly PairRecord[]): string[] {
  const lines = ['## Servers', ''];
  for (const role of ['reference', 'candidate'] as const) {
    const identity = meta.servers[role];
    const reported = pairs
      .map((p) => (role === 'reference' ? p.sides.a : p.slot.kind === 'main' ? p.sides.b : undefined))
      .find((side) => side?.result?.versions.server)?.result?.versions.server;
    lines.push(
      `- ${role}: ${identity.name}, image \`${identity.image}\` \`${identity.imageId ?? 'id not known'}\`, ` +
        `${identity.binarySha256 ? `binary sha256 \`${identity.binarySha256}\`, ` : ''}recipe sha256 \`${identity.recipeSha256}\`, ` +
        `version it reports: ${reported ?? 'none'}`,
    );
  }
  return lines;
}

export function reportOf(meta: Meta, pairs: readonly PairRecord[]): { markdown: string; values: string } {
  const judged = rowsOf(pairs, meta.timeline);
  const rows = inDoubt(lostTries(pairs)) ? withoutPasses(judged) : judged;
  const markdown = [
    headLines(meta, pairs, rows),
    reactionLines(pairs, meta.timeline, { table, pairName, sideName }),
    resultLines(meta, pairs, rows),
    lookLines(rows),
    valueLines(rows),
    allocatorLines(pairs, meta.timeline, { table, pairName, sideName }),
    pauseLines(pairs, meta.timeline, { table, pairName }),
    faultLines(pairs),
    shortReadingLines(pairs),
    machineLines(pairs),
    serverLines(meta, pairs),
  ]
    .filter((section) => section.length)
    .map((section) => section.join('\n'))
    .join('\n\n');
  // A quick run has no verdict, so none is written anywhere.
  const values = { meta, pairs, rows: meta.quick ? rows.map((row) => ({ ...row, verdict: undefined })) : rows };
  // JSON has no NaN and would write null, which means "never" here.
  const json = JSON.stringify(values, (_, value: unknown) => (Number.isNaN(value) ? undefined : value), 2);
  return { markdown: `${markdown}\n`, values: `${redact(json)}\n` };
}
