/**
 * What was taken out of the sound because the sound device of a browser paused. A pause is no fault of
 * a server, but a server that makes its browsers pause must not gain from it, so it is shown, and a
 * pair whose two sides differ much in it does not count.
 */
import type { SecondSource } from '../metrics/secondSource.ts';
import { LIMITS } from '../metrics/verdict.ts';
import type { RunResult as RigResult } from '../run/result.ts';
import type { StepName } from '../types.ts';
import type { PairKind } from './schedule.ts';
import type { PairRecord } from './session.ts';
import type { TimelinePart } from './timeline.ts';

/** Of the limit of `sound gone`: by so much the time taken out may differ between the sides of a pair. */
const UNEVEN_SHARE = 0.5;

export interface HeardSound {
  /** `label` of the timeline part. */
  label: string;
  step: StepName;
  who: string;
  pausedMs: number;
  sources: SecondSource;
}

export function soundsOf({ steps }: RigResult, timeline: readonly TimelinePart[]): HeardSound[] {
  return steps.flatMap(({ watched }, index) => {
    const { label, step } = timeline[index]!;
    return watched.flatMap(({ viewer, from, sound }) =>
      sound ? [{ label, step, who: `${viewer} sees ${from}`, pausedMs: sound.pausedMs, sources: sound.sources }] : [],
    );
  });
}

const sameTrack = (a: HeardSound) => (b: HeardSound) => a.label === b.label && a.who === b.who;

/** One reason for the whole pair, named after the track that is furthest off. All uneven tracks decide which side is longer. */
export function unevenPauses(sides: PairRecord['sides'] | null): PairRecord['voidBecause'] {
  const other = sides?.b.result?.sound ?? [];
  const uneven = (sides?.a.result?.sound ?? []).flatMap((a) => {
    const b = other.find(sameTrack(a));
    const limit = LIMITS[a.step].goneMs;
    if (!b || limit === undefined) return [];
    const over = Math.abs(a.pausedMs - b.pausedMs) - limit * UNEVEN_SHARE;
    return over > 0 ? [{ a, b, over, allowed: limit * UNEVEN_SHARE }] : [];
  });
  const worst = uneven.sort((x, y) => y.over - x.over)[0];
  if (!worst) return [];
  const { a, b, allowed } = worst;
  const sum = uneven.reduce((all, one) => all + one.b.pausedMs - one.a.pausedMs, 0);
  const more = uneven.length > 1 ? `, and ${uneven.length - 1} more tracks` : '';
  return [{
    side: 'both',
    kind: 'rig',
    reason: `the sound devices paused unevenly: ${a.label}, ${a.who}, ${Math.round(a.pausedMs)} and ${Math.round(b.pausedMs)} ms, ${allowed} ms apart is allowed${more}`,
    ...(sum === 0 ? {} : { longer: sum > 0 ? 'b' : 'a' }),
  }];
}

/** Written next to `sound gone` when it was so on either side of any pair that counts. */
export function sourcesMark(pairs: readonly PairRecord[], label: string, who: string): string {
  const seen = pairs
    .filter((pair) => pair.voidBecause.length === 0)
    .flatMap(({ sides }) => [sides.a, sides.b].flatMap(({ result }) => result?.sound ?? []))
    .flatMap((s) => (s.label === label && s.who === who ? [s.sources] : []));
  if (seen.includes('disagrees')) return ' (sources disagree)';
  return seen.includes('no-counters') ? ' (no second source)' : '';
}

/** How the report writes a table and names a pair. */
interface Style {
  table(head: readonly string[], body: readonly (readonly string[])[]): string[];
  pairName(kind: PairKind, no: number): string;
}

/** What was taken out in the pairs that count, by track and by server. */
export function pauseLines(pairs: readonly PairRecord[], timeline: readonly TimelinePart[], { table, pairName }: Style): string[] {
  const counted = pairs.filter((pair) => pair.voidBecause.length === 0);
  const sums = new Map<string, { ms: number; runs: number }>();
  for (const { sides } of counted) {
    for (const { server, result } of [sides.a, sides.b]) {
      const { ms, runs } = sums.get(server) ?? { ms: 0, runs: 0 };
      sums.set(server, { ms: ms + (result?.sound ?? []).reduce((all, s) => all + s.pausedMs, 0), runs: runs + 1 });
    }
  }
  if (counted.length === 0) return [];
  const order = (label: string) => timeline.findIndex((part) => part.label === label);
  const tracks = new Map(
    counted.flatMap(({ sides }) => [sides.a, sides.b].flatMap(({ result }) => (result?.sound ?? []).map((s) => [`${s.label}\n${s.who}`, s] as const))),
  );
  const rows = [...tracks.values()].sort((a, b) => order(a.label) - order(b.label) || a.who.localeCompare(b.who));
  const body = rows
    .map((row) => {
      const ms = (side: PairRecord['sides']['a']) => side.result?.sound?.find(sameTrack(row))?.pausedMs;
      const values = counted.map(({ sides }) => [ms(sides.a), ms(sides.b)] as const);
      const text = (v: number | undefined) => (v === undefined ? 'not measured' : String(Math.round(v)));
      return { some: values.flat().some((v) => v), cells: [row.label, row.who, ...values.map(([a, b]) => `${text(a)} / ${text(b)}`)] };
    })
    .flatMap(({ some, cells }) => (some ? [cells] : []));
  const names = counted.map(({ slot }) => pairName(slot.kind, slot.no));
  return [
    '## Pauses of the sound device',
    '',
    'Taken out of `sound gone`, ms, reference / candidate: gaps in which the audio clock of the watching browser jumped and the browser filled nothing in.',
    '',
    ...[...sums].map(([server, { ms, runs }]) => `- ${server}: ${Math.round(ms)} ms in ${runs} runs`),
    '',
    ...(body.length ? table(['step', 'who', ...names], body) : ['Nothing was taken out.']),
  ];
}
