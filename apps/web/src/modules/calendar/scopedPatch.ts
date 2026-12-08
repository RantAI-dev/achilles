import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import { scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';

export interface ScopedPatchArgs {
  /** The form's request body, as a single-event save would send it. */
  body: PatchEventRequest;
  /** The occurrence being saved. */
  row: SeriesRowRef;
  scope: SeriesScope;
  /** The rule the form built, or null when the event does not repeat. */
  rule: string | null;
  /** True when the repeat control moved away from the stored rule. */
  ruleChanged: boolean;
  /** The series' own start, read from the master. Used for "all" when the start fields were not edited. */
  master: EventResponse | null;
  startTouched: boolean;
}

export interface ScopedPatch {
  id: string;
  body: PatchEventRequest;
}

/**
 * The PATCH a scoped save sends. "this" never carries a rule (edit.rs refuses one), and the rule is
 * sent only when it changed, so the server keeps the series' stored count or end otherwise.
 */
export function scopedPatchRequest(args: ScopedPatchArgs): ScopedPatch {
  const target = scopeTargetFor(args.row, args.scope);
  const body: PatchEventRequest = { ...args.body, editScope: target.editScope };
  delete body.instanceStart;
  if (target.instanceStart !== null) body.instanceStart = target.instanceStart;

  delete body.rrule;
  if (args.ruleChanged && args.scope !== 'this' && args.rule !== null) body.rrule = args.rule;

  // "All" moves the whole series, so an untouched start keeps the series' own first start.
  if (args.scope === 'all' && !args.startTouched && args.master !== null) {
    const m = args.master;
    if (m.isAllDay) {
      Object.assign(body, { isAllDay: true, startOn: m.startOn, endOn: m.endOn });
      delete body.startLocal;
      delete body.timeZone;
      delete body.durationMinutes;
    } else {
      Object.assign(body, { isAllDay: false, startLocal: m.startLocal, timeZone: m.timeZone, durationMinutes: m.durationMinutes });
      delete body.startOn;
      delete body.endOn;
    }
  }

  return { id: target.id, body };
}
