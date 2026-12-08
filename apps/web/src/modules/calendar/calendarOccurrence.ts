/**
 * The key of one row in a view. Occurrences of a series share the master's `id`, so the key adds
 * the instance start; a single event keeps its id.
 */
export function occurrenceKey(row: { id: string; recurrenceInstanceStart: string | null }): string {
  return row.recurrenceInstanceStart === null ? row.id : `${row.id}@${row.recurrenceInstanceStart}`;
}
