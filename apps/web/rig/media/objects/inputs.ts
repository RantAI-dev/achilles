/**
 * The files the scan is given. An error here never repeats what was in a file: keys and names stay
 * out of the output.
 */
import type { Interval } from './across';
import { limits } from './limits';
import type { LogKey, Row } from './open';

export class UsageError extends Error {}

export interface RecordingKey extends LogKey {
  /** The rows of the counted objects, or null when they were not read. */
  rows: Row[] | null;
}

/** A time range the marks have to fill: microseconds of the log clock, or seconds of a finished file. */
export interface Range {
  clock: 'log' | 'file';
  from: number;
  to: number;
  text: string;
}

export interface Options {
  objects: string;
  forbid: string;
  out: string;
  keys?: string;
  openUploads?: string;
  allowed?: string;
  /** The scan is told that nobody judges the times, so it says so instead of failing. */
  timesNotJudged: boolean;
  clockShiftMs: number;
  /** Pictures behind a loss mark do not forbid a clean result. */
  allowLoss: boolean;
  expect: Range[];
}

export const USAGE = `bun rig/media/objects/scan.ts --objects <dir> --forbid <file> --out <dir> [--keys <file>] [--open-uploads <dir>] [--allowed <file> | --times-not-judged] [--clock-shift-ms <n>] [--allow-loss] [--expect-found <from>..<to>]

Logs need the allowed times of their people, or --times-not-judged.
With --expect-found the person with the marks may be there, so their name and ids do not belong in the list of
forbidden strings of that run: any string that is found makes it NOT PROVEN. Only then may the list be empty.

${limits()}`;

function time(text: string): { clock: Range['clock']; value: number } {
  if (/^\d+(\.\d+)?s$/.test(text)) return { clock: 'file', value: Number(text.slice(0, -1)) };
  const value = /^\d{16}$/.test(text) ? Number(text) : Date.parse(text) * 1000;
  if (!Number.isFinite(value)) throw new UsageError('a time is Unix microseconds, an ISO time, or seconds of a file as `12s`');
  return { clock: 'log', value };
}

export function parseRange(text: string): Range {
  const [a, b, more] = text.split('..');
  if (a === undefined || b === undefined || more !== undefined) throw new UsageError('a range is <from>..<to>');
  const from = time(a);
  const to = time(b);
  if (from.clock !== to.clock || !(to.value > from.value)) throw new UsageError('a range goes forward on one clock');
  return { clock: from.clock, from: from.value, to: to.value, text };
}

export function parseArgs(args: string[]): Options {
  const found = new Map<string, string>();
  const expect: Range[] = [];
  const names = ['--objects', '--forbid', '--out', '--keys', '--open-uploads', '--allowed', '--clock-shift-ms'];
  let allowLoss = false;
  let timesNotJudged = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--allow-loss') {
      allowLoss = true;
      continue;
    }
    if (flag === '--times-not-judged') {
      timesNotJudged = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    if (flag === '--expect-found') expect.push(parseRange(value));
    else if (names.includes(flag) && !found.has(flag)) found.set(flag, value);
    else throw new UsageError(`unknown or repeated option ${flag}`);
  }
  const need = (flag: string): string => {
    const value = found.get(flag);
    if (value === undefined) throw new UsageError(`${flag} is missing`);
    return value;
  };
  if (timesNotJudged && found.has('--allowed')) throw new UsageError('--allowed and --times-not-judged contradict each other');
  const shift = found.get('--clock-shift-ms') ?? '0';
  if (!/^\d+$/.test(shift)) throw new UsageError('--clock-shift-ms is a whole number of milliseconds');
  return {
    clockShiftMs: Number(shift),
    allowLoss,
    objects: need('--objects'),
    forbid: need('--forbid'),
    out: need('--out'),
    keys: found.get('--keys'),
    openUploads: found.get('--open-uploads'),
    allowed: found.get('--allowed'),
    timesNotJudged,
    expect,
  };
}

/** One string per line. */
export function parseForbid(text: string, mayBeEmpty = false): string[] {
  const list = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (list.length === 0 && !mayBeEmpty) throw new UsageError('the list of forbidden strings is empty, which only --expect-found allows');
  if (list.some((s) => s.length < 3)) throw new UsageError('a forbidden string shorter than 3 characters matches by chance');
  return list;
}

function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${what} is not JSON`);
  }
}

const record = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UsageError(what);
  return value as Record<string, unknown>;
};

/** 32 bytes written as hex or base64. */
function secret(value: unknown): Uint8Array {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, /^[0-9a-fA-F]{64}$/.test(value) ? 'hex' : 'base64');
    if (bytes.length === 32) return Uint8Array.from(bytes);
  }
  throw new UsageError('a master key or salt is not 32 bytes in hex or base64');
}

function row(value: unknown): Row {
  const r = record(value, 'a row is not an object');
  const whole = ['fence', 'seq', 'bytes', 'firstUs', 'lastUs'].every((key) => Number.isSafeInteger(r[key]));
  if (!whole || typeof r.sha256 !== 'string') throw new UsageError('a row needs fence, seq, bytes, sha256, firstUs and lastUs');
  return r as unknown as Row;
}

/** `{ "recordings": { "<id>": { "masterKey", "keySalt", "rows"? } } }` */
export function parseKeys(text: string): Map<string, RecordingKey> {
  const recordings = record(record(json(text, 'the key file'), 'the key file is not an object').recordings, 'the key file has no recordings');
  return new Map(
    Object.entries(recordings).map(([id, value]) => {
      const r = record(value, 'a recording of the key file is not an object');
      const rows = r.rows === undefined ? null : Array.isArray(r.rows) ? r.rows.map(row) : null;
      if (r.rows !== undefined && rows === null) throw new UsageError('rows is not a list');
      return [id.toLowerCase(), { master: secret(r.masterKey), salt: secret(r.keySalt), rows }];
    }),
  );
}

/** `{ "<recording id>": [{ "identity", "connectionId", "fromUs", "toUs": null, "marked"?: true }] }` */
export function parseAllowed(text: string): Map<string, Interval[]> {
  const all = record(json(text, 'the file of allowed times'), 'the file of allowed times is not an object');
  return new Map(
    Object.entries(all).map(([id, list]) => {
      if (!Array.isArray(list)) throw new UsageError('allowed times are a list per recording');
      const intervals = list.map((value) => {
        const i = record(value, 'an allowed time is not an object');
        const good = typeof i.identity === 'string' && typeof i.connectionId === 'string' && Number.isSafeInteger(i.fromUs);
        const open = i.toUs === null || Number.isSafeInteger(i.toUs);
        if (!good || !open || (i.marked !== undefined && typeof i.marked !== 'boolean')) throw new UsageError('an allowed time needs identity, connectionId, fromUs and toUs');
        return i as unknown as Interval;
      });
      return [id.toLowerCase(), intervals];
    }),
  );
}
