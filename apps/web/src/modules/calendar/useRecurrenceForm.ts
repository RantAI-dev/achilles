import { useEffect, useMemo, useRef, useState } from 'react';
import type { SeriesStart } from '../../lib/rrule';
import { buildRepeatRule, isoWeekdayOf, seriesStartDate, type RepeatEnd, type RepeatState } from './recurrenceRule';
import { previewRule, type RulePreview } from './recurrencePreview';
import { baseWeekdaysFor, displayStateOf, EMPTY_EDITS, monthlySentence, pickWeekdays, sameEnd, sameWeekdaySet, storedEndOf, storedRuleForCrossing, touchedPartsOf, type SeriesRuleEdits } from './seriesRuleEdit';
import { startInStoredZone } from './seriesStartShift';

export function sameRepeatState(a: RepeatState, b: RepeatState): boolean {
  if (a.freq !== b.freq || a.interval !== b.interval) return false;
  if (!sameEnd(a.end, b.end)) return false;
  const wa = [...a.weekdays].sort((x, y) => x - y).join(',');
  const wb = [...b.weekdays].sort((x, y) => x - y).join(',');
  return wa === wb;
}

interface RecurrenceFormArgs {
  open: boolean;
  /** The opening this form belongs to; the initial rule applies once per opening, never per data change. */
  openingKey: string;
  /** New-event path: the state the control opens with. A series edit derives its opening state instead. */
  initial: RepeatState;
  start: SeriesStart;
  hasRoom: boolean;
  /** The stored rule of the series being edited; with `occurrenceStart` it puts the hook in series mode. */
  storedRule?: string | null;
  /** The opened occurrence's own start in the series zone (the zone its row carries). */
  occurrenceStart?: SeriesStart | null;
  /** The viewer's zone, used when a timed series switches to all-day. */
  viewerTimeZone?: string | null;
}

/**
 * The repeat control for a new event holds one state and builds one rule. Until the user picks or
 * clears a weekday chip, a weekly repeat follows the form's date (as in Google Calendar), so the
 * first occurrence always falls on a repeat day; a pick freezes the chips, and the parser's
 * message then tells them to add the moved day. For a series edit it holds per-part edits instead
 * (see seriesRuleEdit.ts): `setState` turns what the control emits into the part that changed,
 * judged against the state it showed, so a moved date re-bases the weekday chips without freezing
 * the other parts. The state it opens with comes from the stored rule and the opened occurrence
 * alone, never from the master, so a late master changes nothing the user sees or typed.
 * Per-scope rules are resolved in useSeriesEdit.ts.
 */
export function useRecurrenceForm({ open, openingKey, initial, start, hasRoom, storedRule, occurrenceStart, viewerTimeZone }: RecurrenceFormArgs) {
  const [state, setStateRaw] = useState<RepeatState>(initial);
  const [weekdaysPicked, setWeekdaysPicked] = useState(false);
  const [appliedInitial, setAppliedInitial] = useState<RepeatState>(initial);
  const [edits, setEdits] = useState<SeriesRuleEdits>(EMPTY_EDITS);
  // The last count and end date shown, so switching Ends away and back restores them.
  const [rememberedEnd, setRememberedEnd] = useState<{ count?: number; until?: string }>({});
  const initialKey = JSON.stringify(initial);
  const stored = storedRule ?? null;
  const occurrence = occurrenceStart ?? null;
  const isSeries = stored !== null && occurrence !== null;

  const appliedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      appliedRef.current = null;
      return;
    }
    if (appliedRef.current === openingKey) return;
    appliedRef.current = openingKey;
    const applied = JSON.parse(initialKey) as RepeatState;
    setAppliedInitial(applied);
    setStateRaw(applied);
    setWeekdaysPicked(false);
    setEdits(EMPTY_EDITS);
    const seedEnd = stored !== null && occurrence !== null ? storedEndOf(stored, occurrence) : applied.end;
    // A stored end date is read again when it comes back: it can move with the start (see storedRuleForCrossing).
    setRememberedEnd(seedEnd.kind === 'count' ? { count: seedEnd.count } : seedEnd.kind === 'until' && stored === null ? { until: seedEnd.date } : {});
    // Seeded once per opening from the row that opened it; later prop changes must not reseed.
  }, [open, openingKey, initialKey]);

  const startKey = JSON.stringify(start);
  const occurrenceKey = JSON.stringify(occurrence);
  const formStored = useMemo(
    () => (occurrence !== null ? startInStoredZone(JSON.parse(startKey) as SeriesStart, JSON.parse(occurrenceKey) as SeriesStart) : (JSON.parse(startKey) as SeriesStart)),
    [startKey, occurrenceKey]
  );
  // A weekly day nobody chose is the form's date, in the zone the form shows it in; only a new
  // event follows the date this way, a series edit re-bases through baseWeekdaysFor instead.
  const followedState = useMemo(
    () => (!isSeries && !weekdaysPicked ? { ...state, weekdays: [isoWeekdayOf(seriesStartDate(formStored))] } : state),
    [isSeries, weekdaysPicked, state, formStored]
  );
  const baseRule = useMemo(
    () => (isSeries && stored !== null
      ? storedRuleForCrossing({
          storedRule: stored,
          formStart: JSON.parse(startKey) as SeriesStart,
          openedStart: JSON.parse(occurrenceKey) as SeriesStart,
          viewerTimeZone,
        }).rule
      : stored),
    [isSeries, stored, startKey, occurrenceKey, viewerTimeZone]
  );
  const baseWeekdays = useMemo(
    () => (isSeries && baseRule !== null && occurrence !== null
      ? baseWeekdaysFor({ storedRule: baseRule, occurrenceStart: JSON.parse(occurrenceKey) as SeriesStart, formStart: JSON.parse(JSON.stringify(formStored)) as SeriesStart })
      : []),
    [isSeries, baseRule, occurrenceKey, formStored]
  );
  const touched = isSeries && baseRule !== null && occurrence !== null
    ? touchedPartsOf({ storedRule: baseRule, edits, baseWeekdays, occurrenceStart: occurrence })
    : null;
  const displayState = isSeries && baseRule !== null && occurrence !== null
    ? displayStateOf({ storedRule: baseRule, edits, baseWeekdays, occurrenceStart: occurrence })
    : followedState;
  const changed = touched !== null ? touched.any : !sameRepeatState(state, appliedInitial);

  const remember = (end: RepeatEnd) => {
    if (end.kind === 'count') setRememberedEnd((prev) => (prev.count === end.count ? prev : { ...prev, count: end.count }));
    else if (end.kind === 'until') setRememberedEnd((prev) => (prev.until === end.date ? prev : { ...prev, until: end.date }));
  };

  const setState = (next: RepeatState) => {
    if (isSeries && stored !== null && occurrence !== null) {
      const prev = displayState;
      const baseEnd = storedEndOf(baseRule ?? stored, occurrence);
      const nextEdits: SeriesRuleEdits = { ...edits, addedWeekdays: [...edits.addedWeekdays], removedWeekdays: [...edits.removedWeekdays] };
      if (next.freq !== prev.freq) nextEdits.freq = next.freq;
      if (next.interval !== prev.interval) nextEdits.interval = next.interval;
      if (next.freq === 'weekly' && !sameWeekdaySet(next.weekdays, prev.weekdays)) {
        Object.assign(nextEdits, pickWeekdays(nextEdits, baseWeekdays, next.weekdays));
      }
      if (!sameEnd(next.end, prev.end)) {
        let end: RepeatEnd = next.end;
        if (next.end.kind !== prev.end.kind) {
          if (next.end.kind === 'count') end = { kind: 'count', count: rememberedEnd.count ?? next.end.count };
          else if (next.end.kind === 'until') end = rememberedEnd.until === undefined && baseEnd.kind === 'until' ? baseEnd : { kind: 'until', date: rememberedEnd.until ?? seriesStartDate(formStored) };
        }
        if (sameEnd(end, baseEnd)) delete nextEdits.end;
        else nextEdits.end = end;
        // The stored end date is not remembered, so it is read again; an older pick must not stand in for it.
        if (end.kind === 'until' && sameEnd(end, baseEnd)) setRememberedEnd((last) => ({ ...last, until: undefined }));
        else remember(end);
      }
      setEdits(nextEdits);
      return;
    }
    let effective = next;
    // Only a chip click (weekly) can change the weekdays the control showed; the other parts send them back as shown.
    if (!sameWeekdaySet(next.weekdays, displayState.weekdays)) setWeekdaysPicked(true);
    if (next.end.kind !== state.end.kind) {
      if (next.end.kind === 'count' && rememberedEnd.count !== undefined) effective = { ...next, end: { kind: 'count', count: rememberedEnd.count } };
      else if (next.end.kind === 'until') effective = { ...next, end: { kind: 'until', date: rememberedEnd.until ?? seriesStartDate(JSON.parse(startKey) as SeriesStart) } };
    }
    remember(effective.end);
    setStateRaw(effective);
  };

  const built = useMemo(() => {
    if (isSeries) return { ok: true as const, rule: null };
    return buildRepeatRule(followedState, JSON.parse(startKey) as SeriesStart, hasRoom);
  }, [isSeries, followedState, startKey, hasRoom]);
  const rule = built.ok ? built.rule : null;
  const error = built.ok ? null : built.message;
  const preview = useMemo<RulePreview | null>(() => {
    if (isSeries || rule === null) return null;
    return previewRule(rule, JSON.parse(startKey) as SeriesStart);
  }, [isSeries, rule, startKey]);

  return {
    state: displayState,
    displayState,
    setState,
    rule,
    error,
    preview,
    changed,
    edits: isSeries ? edits : EMPTY_EDITS,
    touched,
    baseWeekdays,
    monthlySentence: touched !== null && baseRule !== null
      ? monthlySentence({ storedRule: baseRule, chosenFreq: touched.chosenFreq, freqTouched: touched.freq })
      : null,
    /** An unchanged count is the whole series' own; a typed one is sent as typed for both scopes. */
    countHint: touched === null || displayState.end.kind !== 'count' ? null
      : touched.end ? 'For this and following events, counted from this event.' : 'Counted from the first event of the series.',
  };
}
