import type { QueryRow } from '../contract';

/** Keeps the first row for each id while preserving input order. */
export function dedupeRowsById(rows: QueryRow[]): QueryRow[] {
  const seen = new Set<string>();
  const unique: QueryRow[] = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique;
}
