/** Renders a repeated-starts comparison as `report.md` and `values.json`. */
import { besideLimit } from '../compare/besideLimit.ts';
import { redact } from '../driver/redact.ts';
import { WATCH_MS } from './driveShare.ts';
import type { JudgedStart } from './judged.ts';
import { SHARER, THIRD } from './stage.ts';
import { isBroken, valuesReplacer } from './validate.ts';
import { isPass, type BlockRecord, type Role, type RowVerdict, type Unit, type VersusMeta, type VersusResult } from './verdict.ts';

const OUTCOMES = { 'not-worse': 'not worse', worse: 'worse', 'can-not-tell': 'can not be told', shown: 'shown' } as const;
const NEVER_S = `> ${WATCH_MS / 1000} s`;
const cell = (text: string) => redact(text).replaceAll(/\s+/g, ' ').replaceAll('|', '\\|');
const mdTable = (head: readonly string[], body: readonly (readonly string[])[]) => [
  `| ${head.map(cell).join(' | ')} |`,
  `| ${head.map(() => '---').join(' | ')} |`,
  ...body.map((row) => `| ${row.map(cell).join(' | ')} |`),
];

const fmt = (value: number | null | undefined, unit: Unit): string => {
  if (value === undefined) return 'not measured';
  if (value === null) return 'never';
  // A difference to a side that is never. A broken value of a start does not get here as a number.
  if (Math.abs(value) === Infinity) return value > 0 ? 'never' : '-never';
  if (isBroken(value)) return 'broken';
  return unit === 'ms' ? String(Math.round(value)) : value.toFixed(1);
};

const fmtDiff = (row: RowVerdict): string => {
  if (row.diff === null) return 'both never';
  const raw = fmt(row.diff, row.unit);
  if (typeof row.diff !== 'number' || !Number.isFinite(row.diff)) return raw;
  const num = row.limit !== undefined ? besideLimit(raw, row.diff, row.limit) : raw;
  return row.diff > 0 ? `+${num}` : num;
};

const fmtSide = (row: RowVerdict, value: number | null | undefined, role: Role): string => {
  const text = fmt(value, row.unit);
  return row.counts ? `${text} (${row.counts[role][0]}/${row.counts[role][1]})` : text;
};

function versionsOf(blocks: readonly BlockRecord[], role: Role): string {
  const found = blocks.filter((b) => b.role === role);
  const pick = (key: keyof BlockRecord['session']['versions']) =>
    found.map((b) => b.session.versions[key]).find((v) => v !== null) ?? 'unknown';
  return `server ${pick('server')}, viewer ${pick('viewer')}, senders ${pick('senders')}, client ${pick('client')}`;
}

function firstLine(meta: VersusMeta, blocks: readonly BlockRecord[]): string {
  const browser = meta.browser === 'chrome' ? 'Chrome' : 'Firefox';
  return `# ${browser}, ${meta.shape}, ${meta.servers.reference} (${versionsOf(blocks, 'reference')}) vs ${meta.servers.candidate} (${versionsOf(blocks, 'candidate')})`;
}

export function resultLine(meta: VersusMeta, result: VersusResult): string {
  const judged = result.rows.filter((r) => r.outcome !== 'shown');
  const count = (o: RowVerdict['outcome']) => judged.filter((r) => r.outcome === o).length;
  const [notWorse, worse, open] = [count('not-worse'), count('worse'), count('can-not-tell')];
  const pass = isPass(meta, result);
  const prefix = pass ? 'RESULT: all rows not worse' : 'RESULT: not a pass';
  const loadPct = `${(Math.abs(result.loadShareDiff) * 100).toFixed(1)} pts`;
  const notes = [
    ...(meta.stopReason ? [`Stopped: ${meta.stopReason}.`] : []),
    ...(meta.state === 'interrupted' ? ['Interrupted.'] : []),
    ...(meta.state === 'running' ? ['Still running.'] : []),
    ...result.sessionInDoubt.map((r) => `${r}.`),
    ...(result.candLostMoreLoad ? [`Candidate lost ${loadPct} more starts to load than reference.`] : []),
    ...(result.refLostMoreLoad ? [`Reference lost ${loadPct} more starts to load than candidate.`] : []),
  ];
  return `${prefix} (${notWorse} not worse, ${worse} worse, ${open} open).${notes.length ? ` ${notes.join(' ')}` : ''}`;
}

const sec = (ms: unknown) => (isBroken(ms) ? 'broken' : ms === null ? NEVER_S : ((ms as number) / 1000).toFixed(1));
const whole = (ms: unknown) => (isBroken(ms) ? 'broken' : ms === null ? 'never' : String(Math.round(ms as number)));
const pct = (v: unknown) => (isBroken(v) ? 'broken' : v === null ? '-' : (v as number).toFixed(1));
const stateOf = (s: JudgedStart) => (s.void.length > 0 ? 'VOID' : s.failed ? 'failed' : 'ok');

function startsTable(meta: VersusMeta, role: Role, blocks: readonly BlockRecord[]): string[] {
  const mine = blocks.filter((b) => b.role === role);
  const ref = role === 'reference';
  const head = meta.what === 'share'
    ? ['block', '#', 'load', 'first pic s', 'sharp s', 'not sharp s', 'frozen s', ...(ref ? ['began', 'DEFICIENT s'] : []), 'state']
    : ['block', '#', 'load', 'conn ms', 'dropped up/down',
        ...[SHARER, THIRD].flatMap((who) => [`${who} snd ms`, 'pic ms', 'filled % 0-5/5-10/10-20', 'gap ms']),
        ...(ref ? ['began', 'DEFICIENT s'] : []), 'state'];
  const body = mine.flatMap((block) => block.session.starts.map((s) => {
    const label = block.attempt > 1 ? `${block.no} try ${block.attempt}` : String(block.no);
    const began = ref ? [s.allocator?.began ?? 'not logged', s.allocator ? (s.allocator.deficientMs / 1000).toFixed(1) : '-'] : [];
    if (meta.what === 'share') {
      const sh = s.share!;
      return [label, String(s.no), s.load.toFixed(1), sec(sh.firstPictureMs), sec(sh.sharpMs), sec(sh.notSharpMs), sec(sh.frozenMs), ...began, stateOf(s)];
    }
    const j = s.join!;
    return [
      label, String(s.no), s.load.toFixed(1), whole(j.connectedMs),
      s.dropped ? `${s.dropped.up}/${s.dropped.down}` : '-',
      ...j.heard.flatMap(({ soundMs, pictureMs, windows }) => [
        whole(soundMs), whole(pictureMs),
        windows.map((w) => pct(w.filledPercent)).join('/'),
        windows.map((w) => (isBroken(w.longestGapMs) ? 'broken' : w.longestGapMs === null ? '-' : String(Math.round(w.longestGapMs)))).join('/'),
      ]),
      ...began, stateOf(s),
    ];
  }));
  const notes = mine.flatMap((b) => [
    ...(!b.serverStarted ? [`Block ${b.no} try ${b.attempt}: server did not start (${b.session.failed ?? 'unknown'})`] : []),
    ...b.session.starts.filter((s) => s.void.length > 0).map((s) => `Block ${b.no} VOID ${s.no}: ${s.void.join('; ')}`),
    ...b.session.starts.filter((s) => s.failed).map((s) => `Block ${b.no} FAILED ${s.no}: ${s.failed}`),
  ]);
  const starts = mine.flatMap((b) => b.session.starts);
  const counted = starts.filter((s) => s.void.length === 0).length;
  const loadVoid = starts.filter((s) => s.voidForLoad).length;
  return [
    `## ${role}: ${meta.servers[role]}`,
    '',
    `Starts: ${starts.length} driven, ${starts.length - counted} void (${loadVoid} for load), ${counted} counted.`,
    '',
    ...(body.length > 0 ? mdTable(head, body) : ['No start was finished.']),
    ...(notes.length > 0 ? ['', ...notes.map((line) => `- ${cell(line)}`)] : []),
  ];
}

export function versusReport(meta: VersusMeta, blocks: readonly BlockRecord[], result: VersusResult): { markdown: string; values: string; summary: string } {
  const summary = resultLine(meta, result);
  const verdictRows = result.rows.map((row) => [
    row.name + (row.broken ? ' (broken)' : ''),
    fmtSide(row, row.reference, 'reference'),
    fmtSide(row, row.candidate, 'candidate'),
    fmtDiff(row),
    row.limit === undefined ? '-' : fmt(row.limit, row.unit),
    row.noise === null ? 'not measured' : fmt(row.noise, row.unit),
    OUTCOMES[row.outcome],
  ]);
  const markdown = [
    firstLine(meta, blocks),
    summary,
    '',
    ...mdTable(['metric', 'reference', 'candidate', 'diff', 'limit', 'noise', 'outcome'], verdictRows),
    '',
    ...startsTable(meta, 'reference', blocks),
    '',
    ...startsTable(meta, 'candidate', blocks),
    '',
  ].join('\n');
  const pass = isPass(meta, result);
  return { markdown, values: `${JSON.stringify({ pass, meta, result }, valuesReplacer, 2)}\n`, summary };
}
