// Which event row and which `editScope` an edit or a cancel sends for one occurrence. Rules follow
// crates/achilles-calendar/src/events/recurrence/edit.rs and cancel.rs: a master takes all three
// scopes, an exception row (a moved occurrence) takes "this" on its own id, and "all" and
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

/** An exception row is a moved occurrence: its own id names it and `seriesId` names the series. A virtual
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
