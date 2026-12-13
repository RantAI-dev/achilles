import type { EventResponse, PatchEventRequest } from '../../../api/clients/calendar';
import type { SeriesStart } from '../../../lib/rrule';
import { isExceptionRow, type SeriesRowRef, type SeriesScope } from '../recurrenceScope';
import { masterSeriesStart, resolveRowScope, scopedPatchRequest, type ResolvedScope, type ScopedPatch } from '../scopedPatch';
import { seriesStartOfBody } from '../seriesStartShift';
import { EMPTY_EDITS, type SeriesRuleEdits } from '../seriesRuleEdit';

export interface ScopedSaveArgs {
  body: PatchEventRequest;
  row: SeriesRowRef;
  scope: SeriesScope;
  /** The series master, when the test has it. Its start and rule are read from it. */
  master?: EventResponse | null;
  /** The master start, for cases that resolve without a master row. */
  masterStart?: SeriesStart | null;
  /** The form start, when it cannot be read from the body. */
  formStart?: SeriesStart;
  occurrenceStart: SeriesStart | null;
  startTouched?: boolean;
  /** The stored rule. Defaults as the form defaults it: the row's own, or the master's for an exception row. */
  storedRule?: string | null;
  edits?: SeriesRuleEdits;
  hasRoom?: boolean;
  viewerTimeZone?: string | null;
}

export interface ScopedSave {
  request: ScopedPatch | null;
  resolution: ResolvedScope;
  refuse: string | null;
}

/**
 * A scoped save as the form makes it: `resolveRowScope` for the scope, then the PATCH from that
 * resolution. The refusal is the resolution's, as the form shows it.
 */
export function scopedSave(args: ScopedSaveArgs): ScopedSave {
  const masterStart = args.masterStart !== undefined ? args.masterStart : args.master ? masterSeriesStart(args.master) : null;
  const formStart = args.formStart ?? seriesStartOfBody(args.body);
  if (formStart === null) throw new Error('scopedSave needs a form start the body describes, or formStart');
  const fromRow = !isExceptionRow(args.row) ? args.row.rrule : null;
  const storedRule = args.storedRule !== undefined ? args.storedRule : fromRow ?? args.master?.rrule ?? null;
  const resolution = resolveRowScope({
    row: args.row,
    scope: args.scope,
    formStart,
    occurrenceStart: args.occurrenceStart,
    masterStart,
    startTouched: args.startTouched ?? false,
    storedRule,
    hasRoom: args.hasRoom ?? false,
    edits: args.edits ?? EMPTY_EDITS,
    viewerTimeZone: args.viewerTimeZone,
  });
  const request = scopedPatchRequest({ body: args.body, row: args.row, scope: args.scope, occurrenceStart: args.occurrenceStart, resolution });
  return { request, resolution, refuse: resolution.refuse };
}
