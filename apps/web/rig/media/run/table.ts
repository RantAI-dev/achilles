import type { FilledIn } from '../metrics/sound.ts';
import type { Recovery } from '../metrics/watch.ts';
import { SIZES } from '../page/sizes.ts';
import { lossShare } from '../stack/shape.ts';
import type { StepMark, TcCounters } from '../types.ts';
import type { RunResult, StepResult, WatchedStep } from './result.ts';

const NOTHING = '-';
const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const whole = (ms: number | null): string => (ms === null ? NOTHING : String(Math.round(ms)));
/** "Never" is said, with the length of the time it was waited for. */
const back = (to: Recovery | null | undefined): string => (!to ? NOTHING : to.never ? `never(${seconds(to.ms)})` : seconds(to.ms));
const filled = (value: FilledIn): string => (value.percent === null ? value.reason : value.percent.toFixed(1));

const HEADS = [
  'watches', 'step', 'frozen s', 'gap s', 'browser s', 'pic/s', 'unread %', 'asked', 'filled %', 'gone s', 'gap ms', 'stretch ms', 'paused ms', 'sources',
  'top s', 'pic s', 'snd s', 'lip ms', 'p95', 'worst', 'wrong',
];

function cells(row: WatchedStep, mark: StepMark): string[] {
  const { picture, sound, lipSync, back: to } = row;
  const wrong = row.wrongPictures === null || row.wrongMelody === null ? NOTHING : `${row.wrongPictures.length}+${row.wrongMelody.length}`;
  const lip = lipSync.result === 'ok'
    ? [whole(lipSync.medianMs), whole(lipSync.p95Ms), whole(lipSync.worstMs)]
    : [lipSync.result, NOTHING, NOTHING];
  return [
    `${row.viewer} < ${row.from}`,
    `${mark.step} ${Math.round((mark.end - mark.start) / 1000)}`,
    seconds(picture.frozenMs), seconds(picture.longestGapMs),
    row.browserFrozenMs === null ? 'no source' : seconds(row.browserFrozenMs),
    picture.picturesPerSecond.toFixed(1),
    picture.unreadableShare === null ? NOTHING : (picture.unreadableShare * 100).toFixed(1),
    row.askedHeight === null ? NOTHING : String(row.askedHeight),
    filled(row.filledIn),
    ...(sound?.unsteady ? ['clock', 'clock', 'clock'] : [sound ? seconds(sound.goneMs) : NOTHING, whole(sound?.longestGapMs ?? null), whole(sound?.stretchedMs ?? null)]),
    whole(sound?.pausedMs ?? null), sound?.sources ?? NOTHING,
    back(to?.toTop), back(to?.toPicture), back(to?.toSound),
    ...lip, wrong,
  ];
}

/** Columns as wide as their widest cell, the first two to the left and numbers to the right. */
export function columns(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows.map((row) => row.map((cell, i) => (i < 2 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join('  ').trimEnd());
}

function shapedLine({ mark, load, freeMemoryMb }: StepResult): string {
  const start = `  ${mark.step} ${Math.round((mark.end - mark.start) / 1000)} s: load ${load.toFixed(1)}, ${freeMemoryMb} MB free`;
  if (!mark.shaped) return start;
  const way = (name: string, counters: TcCounters) => {
    const lost = lossShare(counters);
    const rate = (counters.sentBytes * 8) / (mark.end - mark.start);
    return `${name} ${rate.toFixed(0)} kbit/s, ${lost === null ? 'no packets' : `${(lost * 100).toFixed(1)}% dropped`}, ${counters.bypassedPackets} around the filter`;
  };
  return `${start}; ${way('up', mark.shaped.up)}; ${way('down', mark.shaped.down)}`;
}

/** The whole result as text for a person to read. */
export function table(result: RunResult): string {
  const { browser, size, people, shaped, versions, loopback, validity, cpu } = result;
  const { width, height } = SIZES[size];
  const offset = !loopback || loopback.medianMs === null
    ? 'not known'
    : `${whole(loopback.medianMs)} ms (worst second ${whole(loopback.worstMs)}, load ${loopback.load.toFixed(1)})`;
  // One person watched after the other, the shaped person's own numbers first.
  const rows = (result.steps[0]?.watched ?? []).flatMap((_, i) => result.steps.map(({ mark, watched }) => cells(watched[i]!, mark)));
  const share = (use: { usedMs: number; periods: number; throttled: number }) =>
    `${(use.usedMs / Math.max(1, use.periods * 100)).toFixed(2)} cores, ${((use.throttled * 100) / Math.max(1, use.periods)).toFixed(1)}% throttled`;
  return [
    `${browser}, ${width}x${height}, ${people.length} people. ${result.recipe}, ${versions.browser ?? 'browser unknown'}, client ${versions.client ?? 'unknown'}`,
    `${shaped} is shaped. Who watches comes first, then who is watched.`,
    `Lip sync: plus means the picture is late. Without any server this browser gives ${offset}. It is not subtracted.`,
    ...(result.failed === null ? [] : [`The run ended early: ${result.failed}`]),
    `${validity.valid ? 'valid' : `VOID: ${validity.reasons.map(({ text }) => text).join('; ')}`}`,
    '',
    ...(rows.length > 0 ? columns([HEADS, ...rows]) : ['no step was finished']),
    '',
    'Steps:',
    ...result.steps.map(shapedLine),
    `Browsers: ${Object.entries(cpu).map(([who, use]) => `${who} ${share(use)}`).join('; ') || 'not read'}`,
    `Everything is in ${result.out}`,
  ].join('\n');
}
