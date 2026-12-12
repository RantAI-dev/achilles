// Which event row and which `editScope` an edit or a cancel sends for one occurrence. Rules follow
// crates/achilles-calendar/src/events/recurrence/edit.rs and cancel.rs: a master takes all three
// scopes, an exception row (an occurrence with its own row) takes "this" on its own id, and "all" and
// "following" go to the series id.

export type SeriesScope = 'this' | 'following' | 'all';

/** The fields of an event row that decide the scope mapping. */
export interface SeriesRowRef {
  id: string;
  seriesId: string | null;
  rrule: string | null;
  recurrenceInstanceStart: string | null;
}

export interface ScopeTarget {
  /** The event id in the path: the master's, the exception's, or the series id for "all" and "following". */
  id: string;
  editScope: SeriesScope;
  /** The occurrence's instance key; null when the server takes none. */
  instanceStart: string | null;
}

export function isSeriesOccurrence(row: Pick<SeriesRowRef, 'rrule' | 'seriesId'>): boolean {
  return Boolean(row.rrule) || Boolean(row.seriesId);
}

/** The fields of an occurrence row that decide whether it moved from its instance start. */
export interface OccurrenceStartRef {
  isAllDay: boolean;
  startAt: string;
  startOn: string | null;
  date: string;
  recurrenceInstanceStart: string | null;
}

/**
 * True when an occurrence starts somewhere other than the instance its row replaces. An exception
 * row is not by itself a move: a rename or a cancel also gets its own row, at the same start. Timed
 * keys are the occurrence instant; all-day keys are UTC midnight of the original date.
 */
export function isMovedOccurrence(row: OccurrenceStartRef): boolean {
  const original = row.recurrenceInstanceStart;
  if (original === null) return false;
  if (row.isAllDay) {
    const originalMs = Date.parse(original);
    const originalDate = Number.isNaN(originalMs)
      ? original.slice(0, 10)
      : new Date(originalMs).toISOString().slice(0, 10);
    return (row.startOn ?? row.date) !== originalDate;
  }
  const startMs = Date.parse(row.startAt);
  const originalMs = Date.parse(original);
  if (Number.isNaN(startMs) || Number.isNaN(originalMs)) return row.startAt !== original;
  return startMs !== originalMs;
}

/** An exception row has its own id and `seriesId` names the series. A virtual
 * occurrence carries the master's id again, so it is not an exception row. */
export function isExceptionRow(row: SeriesRowRef): boolean {
  return Boolean(row.seriesId) && row.id !== row.seriesId;
}

export function scopeTargetFor(row: SeriesRowRef, scope: SeriesScope): ScopeTarget {
  const key = row.recurrenceInstanceStart;
  if (isExceptionRow(row)) {
    if (scope === 'this') return { id: row.id, editScope: 'this', instanceStart: null };
    // The series row takes the key of the moved occurrence: edit.rs accepts it for "following".
    if (scope === 'following') return { id: row.seriesId as string, editScope: 'following', instanceStart: key };
    return { id: row.seriesId as string, editScope: 'all', instanceStart: null };
  }
  if (scope === 'all') return { id: row.id, editScope: 'all', instanceStart: null };
  return { id: row.id, editScope: scope, instanceStart: key };
}

/** The query of a scoped cancel: `editScope`, and `instanceStart` when the target takes one. */
export function cancelScopeQuery(target: ScopeTarget): { editScope: string; instanceStart?: string } {
  return target.instanceStart === null ? { editScope: target.editScope } : { editScope: target.editScope, instanceStart: target.instanceStart };
}
