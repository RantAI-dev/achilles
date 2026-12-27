/** Strict NDJSON reader that counts malformed or wrong-shape lines instead of dropping them silently. */
import { existsSync, readFileSync } from 'node:fs';

export interface NdjsonReadResult<T> {
  items: T[];
  unreadable: number;
  onlyLast: boolean;
}

export function isValidRecord(value: unknown, shape: 't' | 'span' | 'sample'): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (shape === 't') return typeof obj.t === 'number' && Number.isFinite(obj.t);
  if (shape === 'sample') {
    const isObj = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
    return typeof obj.t === 'number' && Number.isFinite(obj.t) && isObj(obj.server) && isObj(obj.calm);
  }
  return (
    typeof obj.start === 'number' &&
    Number.isFinite(obj.start) &&
    typeof obj.end === 'number' &&
    Number.isFinite(obj.end)
  );
}

export function readNdjsonChecked<T>(path: string, shape: 't' | 'span' | 'sample'): NdjsonReadResult<T> {
  if (!existsSync(path)) return { items: [], unreadable: 0, onlyLast: false };
  const raw = readFileSync(path, 'utf8');
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const items: T[] = [];
  const badIndexes: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown;
      if (!isValidRecord(parsed, shape)) {
        badIndexes.push(i);
        continue;
      }
      items.push(parsed as T);
    } catch {
      badIndexes.push(i);
    }
  }
  const unreadable = badIndexes.length;
  const onlyLast = unreadable === 1 && badIndexes[0] === lines.length - 1;
  return { items, unreadable, onlyLast };
}
