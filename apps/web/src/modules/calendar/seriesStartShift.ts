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

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(earlier: string, later: string): number {
  const days = Math.round((Date.parse(`${later}T00:00:00.000Z`) - Date.parse(`${earlier}T00:00:00.000Z`)) / DAY_MS);
  return Number.isFinite(days) ? days : 0;
}

function spanDays(startOn: string, endOn: string): number {
  const days = daysBetween(startOn, endOn);
  return days > 0 ? days : 0;
}

/** The start's calendar date, read in `timeZone` when one is given and the start is timed. */
export function dateInZone(start: SeriesStart, timeZone: string | null): string {
  if (start.kind === 'allDay' || timeZone === null || timeZone === start.timeZone) {
    return start.kind === 'allDay' ? start.startOn : start.startLocal.slice(0, 10);
  }
  const instant = wallClockToInstant(start.startLocal, start.timeZone);
  return instant ? instantToWallClock(instant, timeZone).slice(0, 10) : start.startLocal.slice(0, 10);
}

/**
 * Whether the form still shows the opened row's start. The two wall clocks are compared in the form's
 * zone, because an hour the clocks repeat reads the same twice and cannot be turned back into an instant.
 */
export function showsOpenedStart(form: SeriesStart, opened: SeriesStart | null): boolean {
  if (form.kind === 'allDay') return opened?.kind === 'allDay' && form.startOn === opened.startOn;
  if (opened?.kind !== 'timed') return false;
  const instant = wallClockToInstant(opened.startLocal, opened.timeZone);
  return instant !== null && instantToWallClock(instant, form.timeZone).slice(0, 16) === form.startLocal.slice(0, 16);
}

/** The form's timed start as a wall clock in the stored zone; a start the user left alone is read from the opened row. */
export function startInStoredZone(start: SeriesStart, stored: SeriesStart | null, opened: SeriesStart | null = stored): SeriesStart {
  if (start.kind !== 'timed' || stored?.kind !== 'timed') return start;
  const from = opened?.kind === 'timed' && showsOpenedStart(start, opened) ? opened : start;
  if (from.timeZone === stored.timeZone) return { ...start, startLocal: from.startLocal, timeZone: stored.timeZone };
  const instant = wallClockToInstant(from.startLocal, from.timeZone);
  if (!instant) return start;
  return { ...start, startLocal: instantToWallClock(instant, stored.timeZone), timeZone: stored.timeZone };
}

function startDateOf(start: SeriesStart): string {
  return start.kind === 'allDay' ? start.startOn : start.startLocal.slice(0, 10);
}

/**
 * The series' own start for the instance an exception row replaced: the master's time and length
 * on the instance's date (`movedInstance`: timed the instant, all-day UTC midnight), in the
 * master's zone.
 */
export function instanceSeriesStart(args: { masterStart: SeriesStart; movedInstance: string }): SeriesStart {
  const { masterStart, movedInstance } = args;
  if (masterStart.kind === 'timed') {
    // The master's hour, not the instance's: on a day the clocks skip that hour the instance reads later.
    const date = instantToWallClock(movedInstance, masterStart.timeZone).slice(0, 10);
    return { ...masterStart, startLocal: `${date}T${masterStart.startLocal.slice(11)}` };
  }
  const startOn = new Date(movedInstance).toISOString().slice(0, 10);
  return { kind: 'allDay', startOn, endOn: addDays(startOn, spanDays(masterStart.startOn, masterStart.endOn)) };
}

/**
 * The form start as the series reads it for an exception row, field by field against the row the
 * form opened with: a field left alone (date, time of day, length or all-day span) keeps the
 * series' own value from `instanceStart`/`masterStart`; a changed field keeps the form's (already
 * in the series zone). All three starts share a kind.
 */
export function seriesFormStart(args: {
  formStored: SeriesStart;
  occurrenceStart: SeriesStart;
  masterStart: SeriesStart;
  instanceStart: SeriesStart;
}): SeriesStart {
  const { formStored, masterStart, instanceStart } = args;
  // A row edited on its own can carry another zone than its series.
  const occurrenceStart = startInStoredZone(args.occurrenceStart, masterStart);
  if (formStored.kind === 'timed' && occurrenceStart.kind === 'timed' && masterStart.kind === 'timed' && instanceStart.kind === 'timed') {
    const date = startDateOf(formStored) === startDateOf(occurrenceStart) ? startDateOf(instanceStart) : startDateOf(formStored);
    const time = formStored.startLocal.slice(11) === occurrenceStart.startLocal.slice(11) ? instanceStart.startLocal.slice(11) : formStored.startLocal.slice(11);
    const durationMinutes = formStored.durationMinutes === occurrenceStart.durationMinutes ? masterStart.durationMinutes : formStored.durationMinutes;
    return { kind: 'timed', startLocal: `${date}T${time}`, timeZone: masterStart.timeZone, durationMinutes };
  }
  if (formStored.kind === 'allDay' && occurrenceStart.kind === 'allDay' && masterStart.kind === 'allDay' && instanceStart.kind === 'allDay') {
    const startOn = formStored.startOn === occurrenceStart.startOn ? instanceStart.startOn : formStored.startOn;
    const span = spanDays(formStored.startOn, formStored.endOn) === spanDays(occurrenceStart.startOn, occurrenceStart.endOn)
      ? spanDays(masterStart.startOn, masterStart.endOn)
      : spanDays(formStored.startOn, formStored.endOn);
    return { kind: 'allDay', startOn, endOn: addDays(startOn, span) };
  }
  return formStored;
}

function sameKindAsMaster(form: SeriesStart, occurrence: SeriesStart | null, master: SeriesStart | null): boolean {
  return occurrence !== null && master !== null && form.kind === occurrence.kind && occurrence.kind === master.kind;
}

/**
 * The start of the new series a "this and following" save makes. An occurrence that was moved on its
 * own keeps the series' own date, time and length field by field (see `seriesFormStart`); every
 * other row sends the form's start in the series zone.
 */
export function followingStart(args: {
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  movedInstance: string | null;
}): SeriesStart {
  const { formStart, occurrenceStart, masterStart, movedInstance } = args;
  if (movedInstance !== null && sameKindAsMaster(formStart, occurrenceStart, masterStart) && masterStart !== null && occurrenceStart !== null) {
    const formStored = startInStoredZone(formStart, masterStart, occurrenceStart);
    const instanceStart = instanceSeriesStart({ masterStart, movedInstance });
    return seriesFormStart({ formStored, occurrenceStart, masterStart, instanceStart });
  }
  return startInStoredZone(formStart, masterStart ?? occurrenceStart, occurrenceStart);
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

/** Writes a start into a request body, dropping the fields of the other kind. */
export function putStartInBody(body: PatchEventRequest, start: SeriesStart): void {
  if (start.kind === 'allDay') {
    Object.assign(body, { startOn: start.startOn, endOn: start.endOn });
    delete body.startLocal;
    delete body.timeZone;
    delete body.durationMinutes;
  } else {
    Object.assign(body, { startLocal: start.startLocal, timeZone: start.timeZone, durationMinutes: start.durationMinutes });
    delete body.startOn;
    delete body.endOn;
  }
}

/** Rewrites a timed body start in the opened row's zone, keeping the same instant. All-day bodies pass. */
export function applyStoredZoneToBody(body: PatchEventRequest, opened: SeriesStart | null): void {
  const start = seriesStartOfBody(body);
  if (start?.kind !== 'timed') return;
  const stored = startInStoredZone(start, opened);
  if (stored.kind === 'timed') Object.assign(body, { startLocal: stored.startLocal, timeZone: stored.timeZone });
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
 * not touched, otherwise the master's date shifted by the date the user moved from the opened
 * occurrence, at the form's time and length. A new length alone keeps the master's start. Two timed starts are compared in the master's zone:
 * in a viewer's zone with other clock changes the occurrence can sit an hour off the master. Null when the master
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
  if (args.formStart.kind === 'timed' && args.masterStart.kind === 'timed' && showsOpenedStart(args.formStart, args.occurrenceStart)) {
    return { ...args.masterStart, durationMinutes: args.formStart.durationMinutes };
  }
  const formStart = startInStoredZone(args.formStart, args.masterStart);
  const formZone = formStart.kind === 'timed' ? formStart.timeZone : null;
  const formDate = formStart.kind === 'allDay' ? formStart.startOn : formStart.startLocal.slice(0, 10);
  const delta = daysBetween(dateInZone(args.occurrenceStart, formZone), formDate);
  const newDate = addDays(dateInZone(args.masterStart, formZone), delta);
  if (formStart.kind === 'allDay') {
    return { kind: 'allDay', startOn: newDate, endOn: addDays(newDate, spanDays(formStart.startOn, formStart.endOn)) };
  }
  return { ...formStart, startLocal: `${newDate}T${formStart.startLocal.slice(11)}` };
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
