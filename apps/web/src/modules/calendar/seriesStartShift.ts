// The series start an "all events" save sends. The form edits one occurrence, so its start is
// that occurrence's; applying it to the whole series would cut the occurrences before it.
// Instead the series start moves by exactly what the user changed from the opened occurrence:
// the master's date plus (form date minus occurrence date), at the form's time and length.
// The form works in the viewer's zone, but the result is expressed in the series' own zone,
// so a viewer in another zone never rewrites it. An untouched start sends the master's own
// start unchanged.
import type { PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { instantToWallClock, wallClockToInstant } from '../../lib/zonedTime';
import { buildStartLocal, type CalendarViewEvent } from './calendarMappers';

const DAY_MS = 86_400_000;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(earlier: string, later: string): number {
  const days = Math.round((Date.parse(`${later}T00:00:00.000Z`) - Date.parse(`${earlier}T00:00:00.000Z`)) / DAY_MS);
  return Number.isFinite(days) ? days : 0;
}

function spanDays(startOn: string, endOn: string): number {
  const days = daysBetween(startOn, endOn);
  return days > 0 ? days : 0;
}

/** The start's calendar date, read in `timeZone` when one is given and the start is timed. */
function dateInZone(start: SeriesStart, timeZone: string | null): string {
  if (start.kind === 'allDay' || timeZone === null || timeZone === start.timeZone) {
    return start.kind === 'allDay' ? start.startOn : start.startLocal.slice(0, 10);
  }
  const instant = wallClockToInstant(start.startLocal, start.timeZone);
  return instant ? instantToWallClock(instant, timeZone).slice(0, 10) : start.startLocal.slice(0, 10);
}

/** The timed instant of a start, expressed as a wall clock in the stored start's zone. */
export function startInStoredZone(start: SeriesStart, stored: SeriesStart | null): SeriesStart {
  if (start.kind !== 'timed' || stored?.kind !== 'timed' || start.timeZone === stored.timeZone) return start;
  const instant = wallClockToInstant(start.startLocal, start.timeZone);
  if (!instant) return start;
  return { kind: 'timed', startLocal: instantToWallClock(instant, stored.timeZone), timeZone: stored.timeZone, durationMinutes: start.durationMinutes };
}

/** The form start a request body describes, or null when its fields cannot describe one. */
export function seriesStartOfBody(body: PatchEventRequest): SeriesStart | null {
  const bodyIsAllDay = body.isAllDay ?? body.startLocal === undefined;
  if (bodyIsAllDay) {
    return body.startOn && body.endOn ? { kind: 'allDay', startOn: body.startOn, endOn: body.endOn } : null;
  }
  return body.startLocal && body.timeZone && typeof body.durationMinutes === 'number'
    ? { kind: 'timed', startLocal: body.startLocal, timeZone: body.timeZone, durationMinutes: body.durationMinutes }
    : null;
}

/** Rewrites a timed body start in the stored zone, keeping the same instant. All-day bodies pass. */
export function applyStoredZoneToBody(body: PatchEventRequest, stored: SeriesStart | null): void {
  const start = seriesStartOfBody(body);
  if (!start || start.kind !== 'timed') return;
  const converted = startInStoredZone(start, stored);
  if (converted.kind === 'timed' && converted.timeZone !== start.timeZone) {
    body.startLocal = converted.startLocal;
    body.timeZone = converted.timeZone;
  }
}

/** The start a view row shows, or null when it cannot describe one. Timed rows keep their zone. */
export function seriesStartOfView(view: CalendarViewEvent): SeriesStart | null {
  if (view.isAllDay) {
    const startOn = view.startOn ?? view.date;
    return { kind: 'allDay', startOn, endOn: view.endOn ?? view.endDate };
  }
  if (view.startLocal === null || view.timeZone === null || view.durationMinutes === null) return null;
  return { kind: 'timed', startLocal: view.startLocal, timeZone: view.timeZone, durationMinutes: view.durationMinutes };
}

/**
 * The series start for an "all" save: the master's start unchanged when the form start was
 * not touched, otherwise the master's date (read in the form's zone) shifted by the date the
 * user moved from the opened occurrence, at the form's time and length. Null when the master
 * or, for a touched start, the opened occurrence cannot be read: "all" is never built then.
 */
export function shiftSeriesStartForAll(args: {
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  touched: boolean;
}): SeriesStart | null {
  if (args.masterStart === null) return null;
  if (!args.touched) return args.masterStart;
  if (args.occurrenceStart === null) return null;
  const formZone = args.formStart.kind === 'timed' ? args.formStart.timeZone : null;
  const formDate = args.formStart.kind === 'allDay' ? args.formStart.startOn : args.formStart.startLocal.slice(0, 10);
  const delta = daysBetween(dateInZone(args.occurrenceStart, formZone), formDate);
  const newDate = addDays(dateInZone(args.masterStart, formZone), delta);
  if (args.formStart.kind === 'allDay') {
    return { kind: 'allDay', startOn: newDate, endOn: addDays(newDate, spanDays(args.formStart.startOn, args.formStart.endOn)) };
  }
  const moved: SeriesStart = {
    kind: 'timed',
    startLocal: `${newDate}T${args.formStart.startLocal.slice(11)}`,
    timeZone: args.formStart.timeZone,
    durationMinutes: args.formStart.durationMinutes,
  };
  // The moved instant goes out in the master's zone, so the rule's weekday is read there too.
  return startInStoredZone(moved, args.masterStart);
}

/**
 * Whether the form's start fields moved from the fill the form opened with, switch included.
 * The fill is the viewer's-zone projection (`date`, `startHour`), not the row's stored-zone
 * `startLocal`, so an untouched open reads untouched in every viewer zone.
 */
export function startTouchedByForm(args: {
  editingEvent: CalendarViewEvent | null;
  isAllDay: boolean;
  eventDate: string;
  endDate: string;
  startLocal: string;
  durationMinutes: number;
}): boolean {
  const { editingEvent, isAllDay, eventDate, endDate, startLocal, durationMinutes } = args;
  if (editingEvent === null || isAllDay !== editingEvent.isAllDay) return true;
  if (isAllDay) {
    const fillDate = editingEvent.startOn ?? editingEvent.date;
    const fillEndDate = editingEvent.endOn ?? editingEvent.endDate;
    return eventDate !== fillDate || endDate !== fillEndDate;
  }
  const fillStartLocal = buildStartLocal(editingEvent.date, editingEvent.startHour);
  return startLocal !== fillStartLocal || durationMinutes !== editingEvent.durationMinutes;
}
