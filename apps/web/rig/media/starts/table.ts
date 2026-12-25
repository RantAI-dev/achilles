/** A session of repeated starts as text: one line per start, then what they come to. */
import { median } from '../metrics/median.ts';
import { columns } from '../run/table.ts';
import { lossShare } from '../stack/shape.ts';
import type { BrowserKind, TcCounters } from '../types.ts';
import { WATCH_MS } from './driveShare.ts';
import { WINDOWS } from './joinNumbers.ts';
import type { Judged, JudgedStart } from './judged.ts';
import { SHARP_CONTRAST } from './shareNumbers.ts';
import { SHARER, THIRD, VIEWER } from './stage.ts';

export interface Session extends Judged {
  out: string;
  recipe: string;
  browser: BrowserKind;
  versions: { server: string | null; viewer: string | null; senders: string | null; client: string | null };
  failed: string | null;
}

/** The comparison bears two of its seven tries (`compare/lostTries.ts`), and here no second server stands beside it. */
export const BORNE = { voided: 2, of: 7 } as const;

export const tooManyVoidForLoad = (starts: readonly JudgedStart[]): boolean =>
  starts.filter((start) => start.voidForLoad).length * BORNE.of > starts.length * BORNE.voided;

const NOTHING = '-';
const NEVER = `> ${WATCH_MS / 1000} s`;
const seconds = (ms: number | null): string => (ms === null ? NEVER : (ms / 1000).toFixed(1));
const whole = (ms: number | null): string => (ms === null ? NEVER : String(Math.round(ms)));
const percent = (value: number | null): string => (value === null ? NOTHING : value.toFixed(1));

/** Median and worst. Null stands for "never", which is worse than any number. */
export function spread(values: readonly (number | null)[], show: (value: number) => string): string {
  if (values.length === 0) return NOTHING;
  const said = (value: number) => (value === Infinity ? 'never' : show(value));
  const worst = Math.max(...values.map((value) => value ?? Infinity));
  return `median ${said(median(values) ?? Infinity)}, worst ${said(worst)}`;
}
const inSeconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const inMs = (ms: number) => `${Math.round(ms)} ms`;

const marked = (start: JudgedStart) => (start.void.length > 0 ? 'VOID' : start.failed ? 'failed' : 'ok');

function shareRow(start: JudgedStart): string[] {
  const { share, allocator } = start;
  const turned = allocator && allocator.turnedAfterMs !== null;
  return [
    String(start.no), start.load.toFixed(1),
    seconds(share!.firstPictureMs), seconds(share!.sharpMs), seconds(share!.notSharpMs), seconds(share!.frozenMs),
    allocator ? allocator.began : 'not logged',
    !allocator ? 'not logged' : turned ? 'yes' : 'no',
    turned ? (allocator.turnedAfterMs! / 1000).toFixed(1) : NOTHING,
    !allocator ? NOTHING : `${(allocator.deficientMs / 1000).toFixed(1)}${allocator.stayed ? '+' : ''}`,
    marked(start),
  ];
}

function shareGroup(name: string, starts: readonly JudgedStart[]): string[] {
  const of = (pick: (start: JudgedStart) => number | null) => spread(starts.map(pick), inSeconds);
  return [
    `${name} (${starts.length}):`,
    `  first picture  ${of(({ share }) => share!.firstPictureMs)}`,
    `  first sharp    ${of(({ share }) => share!.sharpMs)}; never sharp ${starts.filter(({ share }) => share!.sharpMs === null).length}`,
    `  not sharp      ${of(({ share }) => share!.notSharpMs)}`,
    `  frozen         ${of(({ share }) => share!.frozenMs)}`,
  ];
}

function allocatorLines(counted: readonly JudgedStart[], liveKit: boolean): string[] {
  if (counted.length === 0) return ['Allocator: no start counts, so it has nothing to say'];
  const logged = counted.filter(({ allocator }) => allocator);
  if (logged.length === 0) {
    const why = liveKit ? ', although LiveKit writes one when the state changes: do not count these starts as open' : '';
    return [`Allocator: not logged, not even on the squeezed link at the end${why}`];
  }
  const open = logged.filter(({ allocator }) => allocator!.began !== 'DEFICIENT');
  const turned = open.filter(({ allocator }) => allocator!.turnedAfterMs !== null);
  return [
    `Allocator: of ${open.length} starts that did not begin DEFICIENT, ${turned.length} turned DEFICIENT while watched` +
      (turned.length === 0 ? '' : `; after ${spread(turned.map(({ allocator }) => allocator!.turnedAfterMs), inSeconds)}` +
        `; for ${spread(turned.map(({ allocator }) => allocator!.deficientMs), inSeconds)}`),
    `           ${logged.length - open.length} began in DEFICIENT and are counted apart`,
  ];
}

function shareText(session: Session, counted: readonly JudgedStart[]): string[] {
  const apart = counted.filter(({ allocator }) => allocator?.began === 'DEFICIENT');
  const rest = counted.filter((start) => !apart.includes(start));
  const contrasts = counted.flatMap(({ share }) => (share!.contrast === null ? [] : [share!.contrast]));
  return [
    ...shareGroup(apart.length > 0 ? 'Counted, not begun in DEFICIENT' : 'Counted', rest),
    ...(apart.length > 0 ? shareGroup('Begun in DEFICIENT', apart) : []),
    ...allocatorLines(counted, session.liveKit),
    `Contrast of the full width pictures: median ${median(contrasts)?.toFixed(3) ?? NOTHING}; sharp from ${SHARP_CONTRAST.toFixed(3)} on`,
  ];
}

const JOIN_HEADS = ['#', 'load', 'conn ms', 'dropped up/down', ...[SHARER, THIRD].flatMap((from) => [
  `${from} snd ms`, 'pic ms', 'filled % 0-5/5-10/10-20', 'gap ms',
]), 'state'];

function joinRow(start: JudgedStart): string[] {
  const { connectedMs, heard } = start.join!;
  return [
    String(start.no), start.load.toFixed(1), whole(connectedMs),
    start.dropped ? `${start.dropped.up}/${start.dropped.down}` : NOTHING,
    ...heard.flatMap(({ soundMs, pictureMs, windows }) => [
      whole(soundMs), whole(pictureMs),
      windows.map(({ filledPercent }) => percent(filledPercent)).join('/'),
      windows.map(({ longestGapMs }) => (longestGapMs === null ? NOTHING : Math.round(longestGapMs))).join('/'),
    ]),
    marked(start),
  ];
}

function joinText(counted: readonly JudgedStart[]): string[] {
  const known = (values: (number | null)[], show: (value: number) => string) => {
    const there = values.filter((value) => value !== null);
    return there.length === 0 ? NOTHING : `${spread(there, show)} (${there.length})`;
  };
  return [
    `Counted (${counted.length}):`,
    `  connected      ${spread(counted.map(({ join }) => join!.connectedMs), inMs)}`,
    ...[SHARER, THIRD].flatMap((from, i) => {
      const heard = counted.map(({ join }) => join!.heard[i]!);
      return [
        `  ${from}: first sound   ${spread(heard.map(({ soundMs }) => soundMs), inMs)}`,
        `  ${from}: first picture ${spread(heard.map(({ pictureMs }) => pictureMs), inMs)}`,
        ...WINDOWS.map(([a, b], w) =>
          `  ${from}: ${a / 1000} to ${b / 1000} s: filled ${known(heard.map(({ windows }) => windows[w]!.filledPercent), (v) => `${v.toFixed(1)}%`)}` +
          `; longest gap ${known(heard.map(({ windows }) => windows[w]!.longestGapMs), inMs)}`),
      ];
    }),
  ];
}

function linkLine({ mark }: Judged): string {
  if (!mark?.shaped) return mark ? 'Link: clean, no counters' : 'Link: counters not read';
  const way = (name: string, counters: TcCounters) => {
    const lost = lossShare(counters);
    return `${name} ${((counters.sentBytes * 8) / (mark.end - mark.start)).toFixed(0)} kbit/s, ` +
      `${lost === null ? 'no packets' : `${(lost * 100).toFixed(1)}% dropped`}, ${counters.bypassedPackets} around the filter`;
  };
  return `Link over ${Math.round((mark.end - mark.start) / 1000)} s: ${way('up', mark.shaped.up)}; ${way('down', mark.shaped.down)}`;
}

function loadLines(starts: readonly JudgedStart[]): string[] {
  const lost = starts.filter((start) => start.voidForLoad).length;
  const tooMany = lost * BORNE.of > starts.length * BORNE.voided;
  return [
    `Void for load: ${lost} of ${starts.length} driven`,
    ...(tooMany ? ['The medians are not to be used: a server that slows this machine loses its worst starts.'] : []),
  ];
}

export function table(session: Session): string {
  const { what, shape, starts, wanted, versions, browser } = session;
  const counted = starts.filter((start) => start.void.length === 0);
  const rows = what === 'share'
    ? [
        ['#', 'load', 'first pic s', 'sharp s', 'not sharp s', 'frozen s', 'began', 'deficient', 'after s', 'for s', 'state'],
        ...starts.map(shareRow),
      ]
    : [JOIN_HEADS, ...starts.map(joinRow)];
  return [
    `${what}, ${shape} on ${VIEWER}'s link, ${browser} watching. ${session.recipe}, server ${versions.server ?? 'unknown'}, ` +
      `viewer ${versions.viewer ?? 'unknown'}, senders ${versions.senders ?? 'unknown'}, client ${versions.client ?? 'unknown'}`,
    ...(session.failed === null ? [] : [`The session ended early: ${session.failed}`]),
    '',
    ...(starts.length > 0 ? columns(rows) : ['no start was finished']),
    '',
    ...starts.filter(({ void: reasons }) => reasons.length > 0).map(({ no, void: reasons }) => `VOID ${no}: ${reasons.join('; ')}`),
    ...starts.filter(({ failed }) => failed).map(({ no, failed }) => `FAILED ${no}: ${failed}`),
    `Starts: ${starts.length} of ${wanted} driven, ${starts.length - counted.length} void, ${counted.length} counted`,
    ...loadLines(starts),
    ...(what === 'share' ? shareText(session, counted) : joinText(counted)),
    linkLine(session),
    `Everything is in ${session.out}`,
  ].join('\n');
}
