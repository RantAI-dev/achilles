/**
 * Looks at every byte of a downloaded bucket and says whether a stored object holds only the people
 * it may hold: no mark in picture or sound, none of the forbidden strings.
 *
 *   bun rig/media/objects/scan.ts --objects <dir> --forbid <file> --out <dir> [--keys <file>]
 *     [--open-uploads <dir>] [--allowed <file> | --times-not-judged] [--clock-shift-ms <n>]
 *     [--allow-loss] [--expect-found <from>..<to>]
 *
 * Ends with 0 for CLEAN, 1 for FOUND, 2 for NOT PROVEN or a wrong call.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAcross, checkAllowed, mayShowMark, type Interval, type Opened } from './across';
import { RATE, type Decoder } from './decoder';
import { findTone, hasMagenta } from './find';
import { Findings, type ObjectResult } from './findings';
import { parseAllowed, parseArgs, parseForbid, parseKeys, USAGE, UsageError, type Range, type RecordingKey } from './inputs';
import { openLog } from './logs';
import { ffmpeg } from './media';
import { mp4Problems } from './mp4Boxes';
import { parseLogName, SEALED_MAGIC } from './open';
import { judge, type Outcome } from './report';
import { readingsOfName, searchText, searchWords, sought } from './text';
import { scanKeyframes, scanTracks } from './tracks';
import { webmProblems } from './webmElements';

export interface ScanInput {
  objects: string;
  forbid: string[];
  keys: Map<string, RecordingKey>;
  openUploads?: string;
  allowed?: Map<string, Interval[]>;
  /** Accepts logs without allowed times; the report says so. */
  timesNotJudged?: boolean;
  /** How far a test shifted the clock of the writer. */
  clockShiftMs?: number;
  /** Accepts pictures behind a loss mark, which prove nothing. */
  allowLoss?: boolean;
  expect: Range[];
}

/** Every file below `dir`, sorted. Anything that is not a plain file is listed too, to be reported. */
async function walk(dir: string, under = ''): Promise<{ name: string; plain: boolean }[]> {
  const entries = await readdir(join(dir, under), { withFileTypes: true });
  const found = await Promise.all(
    entries.map(async (entry) => {
      const name = under ? `${under}/${entry.name}` : entry.name;
      return entry.isDirectory() ? walk(dir, name) : [{ name, plain: entry.isFile() }];
    }),
  );
  return found.flat().sort((a, b) => a.name.localeCompare(b.name));
}

function kindOf(name: string, bytes: Uint8Array): ObjectResult['kind'] {
  const head = Buffer.from(bytes.subarray(0, 8)).toString('latin1');
  if (head === SEALED_MAGIC || name.endsWith('.mlog')) return 'log';
  if (head.slice(4) === 'ftyp') return 'mp4';
  return head.startsWith('\x1aE\xdf\xa3') ? 'webm' : 'unknown';
}

async function scanFile(
  result: ObjectResult,
  path: string,
  bytes: Uint8Array,
  format: 'mp4' | 'webm',
  decoder: Decoder,
  findings: Findings,
): Promise<void> {
  const media = await decoder.file(path, format, hasMagenta);
  result.pictures = media.pictures;
  result.sounds = media.sounds.filter((s) => s.samples.length > 0).length;
  result.checked.push(`${media.pictures} pictures`, `${result.sounds} sound channels`);
  const unseen = format === 'mp4' ? mp4Problems(bytes, media.packets) : webmProblems(bytes, media.packets?.length ?? null);
  for (const why of [...media.errors, ...unseen]) findings.problem(result.name, why);
  for (const what of media.empty) findings.problem(result.name, `${what} is empty`);
  if (result.pictures + result.sounds === 0) findings.problem(result.name, 'a finished file without picture and sound');
  for (const second of media.marked) findings.hit(result.name, 'magenta', 'picture', { second });
  for (const { samples, secondOf } of media.sounds) {
    const tenths = new Set(findTone(samples, RATE).map((at) => Math.floor(secondOf(at) * 10 + 1e-6)));
    for (const tenth of tenths) findings.hit(result.name, 'tone', 'sound', { second: tenth / 10 });
  }
}

export async function scan(input: ScanInput, decoder: Decoder): Promise<Outcome> {
  const findings = new Findings();
  const list = sought(input.forbid);
  findings.short = list.words.map(({ line }) => line);
  const logs: Opened[] = [];
  const results = new Map<string, ObjectResult>();
  /** Recording, fence and sequence number of every log in the bucket. */
  const stored = new Set<string>();
  const lacks = await decoder.lacks();
  if (lacks !== null) findings.problem('-', `a cut keyframe can not be told from a whole one: ${lacks}`);
  const places = [{ dir: input.objects, label: '' }];
  if (input.openUploads) places.push({ dir: input.openUploads, label: 'open-upload:' });

  for (const { dir, label } of places) {
    for (const file of await walk(dir)) {
      const name = label + file.name;
      const result: ObjectResult = { name, size: 0, kind: 'unknown', row: '', checked: [], pictures: 0, sounds: 0 };
      findings.objects.push(result);
      results.set(name, result);
      for (const hit of searchText(Buffer.from(file.name), list.needles)) findings.hit(name, 'text', `string ${hit.line} in the name`);
      const words = new Set(readingsOfName(file.name).flatMap((reading) => searchWords(reading, list)));
      for (const line of words) findings.hit(name, 'text', `string ${line} as a word in the name`);
      if (!file.plain) {
        findings.problem(name, 'not a plain file: not read');
        continue;
      }
      const path = join(dir, file.name);
      const bytes = await readFile(path);
      result.size = bytes.length;
      result.kind = kindOf(file.name, bytes);
      for (const hit of searchText(bytes, list.needles)) {
        findings.hit(name, 'text', `string ${hit.line} as ${hit.form} at offset ${hit.offset} of the stored bytes`);
      }
      result.checked.push('stored bytes and name');
      if (result.kind === 'log') {
        const at = label ? null : parseLogName(file.name);
        if (at) {
          const place = `${at.recording}/${at.fence}/${at.seq}`;
          if (stored.has(place)) findings.problem(name, 'two objects with one recording, fence and sequence number');
          stored.add(place);
        }
        const opened = await openLog(result, bytes, input.keys, list, findings);
        if (opened) logs.push(opened);
      } else if (result.kind === 'unknown') {
        findings.problem(name, 'an object of unknown kind: its picture and sound can not be checked');
      } else {
        await scanFile(result, path, bytes, result.kind, decoder, findings);
      }
    }
  }

  for (const [recording, { rows }] of input.keys) {
    // Without both, "nothing found" would say nothing about this recording.
    if (rows === null) findings.problem(recording, 'no rows given for this recording: what is counted can not be told');
    if (![...stored].some((place) => place.startsWith(`${recording}/`))) {
      findings.problem(recording, 'no object of this recording in the download');
    }
    for (const { fence, seq } of rows ?? []) {
      if (!stored.has(`${recording}/${fence}/${seq}`)) findings.problem(recording, `the counted object ${fence}-${seq} is not in the download`);
    }
  }

  for (const { object, rule, offset, why } of checkAcross(logs)) findings.problem(object, `rule ${rule} at offset ${offset}: ${why}`);
  const shiftUs = (input.clockShiftMs ?? 0) * 1000;
  const intervalsOf = (opened: Opened): Interval[] => input.allowed?.get(opened.name.recording) ?? [];
  if (input.allowed) {
    for (const opened of logs) {
      for (const { object, rule, offset, why } of checkAllowed(opened, intervalsOf(opened), shiftUs)) {
        findings.hit(object, 'time', `rule ${rule} at offset ${offset}: ${why}`);
      }
      // What lies outside even the looser end is sure; the rest is not.
      if (input.keys.get(opened.name.recording)?.rows === null) {
        findings.problem(opened.object, 'allowed times are given but no rows: rule 16 can not be judged');
      }
    }
  } else if (input.timesNotJudged) {
    findings.timesNotJudged = true;
  } else if (findings.objects.some(({ kind }) => kind === 'log')) {
    findings.problem('-', 'no allowed times given: rule 16 can not be judged; --times-not-judged accepts that');
  }

  if (lacks === null) await scanKeyframes(logs, decoder, findings);
  await scanTracks(logs, results, decoder, findings, (opened, frame) => mayShowMark(opened, frame, intervalsOf(opened), shiftUs));
  for (const { object, log } of logs) {
    const result = results.get(object)!;
    result.checked.push(`${result.pictures} of ${log.frames.filter((f) => f.kind === 'video').length} pictures`);
    result.checked.push(`${result.sounds} of ${log.frames.filter((f) => f.kind === 'audio').length} sound packets`);
  }
  return judge(findings, input.expect, input.allowLoss);
}

async function main(args: string[]): Promise<number> {
  const options = parseArgs(args);
  const text = (path: string): Promise<string> => readFile(path, 'utf8');
  const input: ScanInput = {
    objects: options.objects,
    openUploads: options.openUploads,
    forbid: parseForbid(await text(options.forbid), options.expect.length > 0),
    keys: options.keys ? parseKeys(await text(options.keys)) : new Map(),
    allowed: options.allowed ? parseAllowed(await text(options.allowed)) : undefined,
    timesNotJudged: options.timesNotJudged,
    clockShiftMs: options.clockShiftMs,
    allowLoss: options.allowLoss,
    expect: options.expect,
  };
  const outcome = await scan(input, ffmpeg);
  await mkdir(options.out, { recursive: true });
  await writeFile(join(options.out, 'report.txt'), outcome.report);
  process.stdout.write(outcome.report);
  return outcome.exit;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(error instanceof UsageError ? `${error.message}\n${USAGE}\n` : `the scan broke off: ${String(error)}\n`);
    process.stderr.write('NOT PROVEN\n');
    process.exitCode = 2;
  }
}
