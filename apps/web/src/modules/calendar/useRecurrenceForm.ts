import { useEffect, useMemo, useRef, useState } from 'react';
import type { SeriesStart } from '../../lib/rrule';
import { buildRepeatRule, seriesStartDate, type RepeatEnd, type RepeatState } from './recurrenceRule';
import { previewRule, type RulePreview } from './recurrencePreview';
import { baseWeekdaysFor, displayStateOf, EMPTY_EDITS, monthlySentence, sameEnd, sameWeekdaySet, storedEndOf, touchedPartsOf, type SeriesRuleEdits } from './seriesRuleEdit';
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
  /** New-event path only: an alternate start the built rule may be judged against. */
  previewStart?: SeriesStart | null;
  hasRoom: boolean;
  /** The stored rule of the series being edited; with `occurrenceStart` it puts the hook in series mode. */
  storedRule?: string | null;
  /** The opened occurrence's own start in the series zone (the zone its row carries). */
  occurrenceStart?: SeriesStart | null;
}

/**
 * The repeat control for a new event holds one state and builds one rule. For a series edit it
 * holds per-part edits instead (see seriesRuleEdit.ts): `setState` turns what the control emits
 * into the part that changed, judged against the state it showed, so a moved date re-bases the
 * weekday chips without freezing the other parts. The state it opens with comes from the stored
 * rule and the opened occurrence alone, never from the master, so a late master changes nothing
 * the user sees or typed (rule 8). Per-scope rules are resolved in useSeriesEdit.ts.
 */
export function useRecurrenceForm({ open, openingKey, initial, start, previewStart, hasRoom, storedRule, occurrenceStart }: RecurrenceFormArgs) {
  const [state, setStateRaw] = useState<RepeatState>(initial);
  const [appliedInitial, setAppliedInitial] = useState<RepeatState>(initial);
  const [edits, setEdits] = useState<SeriesRuleEdits>(EMPTY_EDITS);
  // The last count and end date shown, so switching Ends away and back restores them (rule 13).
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
    setEdits(EMPTY_EDITS);
    const seedEnd = stored !== null && occurrence !== null ? storedEndOf(stored, occurrence) : applied.end;
    setRememberedEnd(seedEnd.kind === 'count' ? { count: seedEnd.count } : seedEnd.kind === 'until' ? { until: seedEnd.date } : {});
    // Seeded once per opening from the row that opened it; later prop changes must not reseed.
  }, [open, openingKey, initialKey]);

  const startKey = JSON.stringify(start);
  const occurrenceKey = JSON.stringify(occurrence);
  const formStored = useMemo(
    () => (occurrence !== null ? startInStoredZone(JSON.parse(startKey) as SeriesStart, JSON.parse(occurrenceKey) as SeriesStart) : (JSON.parse(startKey) as SeriesStart)),
    [startKey, occurrenceKey]
  );
  const baseWeekdays = useMemo(
    () => (isSeries && stored !== null && occurrence !== null
      ? baseWeekdaysFor({ storedRule: stored, occurrenceStart: JSON.parse(occurrenceKey) as SeriesStart, formStart: JSON.parse(JSON.stringify(formStored)) as SeriesStart })
      : []),
    [isSeries, stored, occurrenceKey, formStored]
  );
  const touched = isSeries && stored !== null && occurrence !== null
    ? touchedPartsOf({ storedRule: stored, edits, baseWeekdays, occurrenceStart: occurrence })
    : null;
  const displayState = isSeries && stored !== null && occurrence !== null
    ? displayStateOf({ storedRule: stored, edits, baseWeekdays, occurrenceStart: occurrence })
    : state;
  const changed = touched !== null ? touched.any : !sameRepeatState(state, appliedInitial);

  const remember = (end: RepeatEnd) => {
    if (end.kind === 'count') setRememberedEnd((prev) => (prev.count === end.count ? prev : { ...prev, count: end.count }));
    else if (end.kind === 'until') setRememberedEnd((prev) => (prev.until === end.date ? prev : { ...prev, until: end.date }));
  };

  const setState = (next: RepeatState) => {
    if (isSeries && stored !== null && occurrence !== null) {
      const prev = displayState;
      const nextEdits: SeriesRuleEdits = { ...edits, addedWeekdays: [...edits.addedWeekdays], removedWeekdays: [...edits.removedWeekdays] };
      if (next.freq !== prev.freq) nextEdits.freq = next.freq;
      if (next.interval !== prev.interval) nextEdits.interval = next.interval;
      if (next.freq === 'weekly' && !sameWeekdaySet(next.weekdays, prev.weekdays)) {
        nextEdits.addedWeekdays = next.weekdays.filter((w) => !baseWeekdays.includes(w));
        nextEdits.removedWeekdays = baseWeekdays.filter((w) => !next.weekdays.includes(w));
      }
      if (!sameEnd(next.end, prev.end)) {
        let end: RepeatEnd = next.end;
        if (next.end.kind !== prev.end.kind) {
          if (next.end.kind === 'count') end = { kind: 'count', count: rememberedEnd.count ?? next.end.count };
          else if (next.end.kind === 'until') end = { kind: 'until', date: rememberedEnd.until ?? seriesStartDate(formStored) };
        }
        nextEdits.end = end;
        remember(end);
      }
      setEdits(nextEdits);
      return;
    }
    let effective = next;
    if (next.end.kind !== state.end.kind) {
      if (next.end.kind === 'count' && rememberedEnd.count !== undefined) effective = { ...next, end: { kind: 'count', count: rememberedEnd.count } };
      else if (next.end.kind === 'until') effective = { ...next, end: { kind: 'until', date: rememberedEnd.until ?? seriesStartDate(JSON.parse(startKey) as SeriesStart) } };
    }
    remember(effective.end);
    setStateRaw(effective);
  };

  const altKey = JSON.stringify(previewStart ?? null);
  const built = useMemo(() => {
    if (isSeries) return { ok: true as const, rule: null };
    const startParsed = JSON.parse(startKey) as SeriesStart;
    const altParsed = JSON.parse(altKey) as SeriesStart | null;
    const own = buildRepeatRule(state, startParsed, hasRoom);
    if (own.ok || altParsed === null || altKey === startKey) return own;
    const fromAlt = buildRepeatRule(state, altParsed, hasRoom);
    return fromAlt.ok ? fromAlt : own;
  }, [isSeries, state, startKey, altKey, hasRoom]);
  const rule = built.ok ? built.rule : null;
  const error = built.ok ? null : built.message;
  const preview = useMemo<RulePreview | null>(() => {
    if (isSeries || rule === null) return null;
    const startParsed = JSON.parse(startKey) as SeriesStart;
    const altParsed = JSON.parse(altKey) as SeriesStart | null;
    return previewRule(rule, altParsed ?? startParsed);
  }, [isSeries, rule, startKey, altKey]);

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
    monthlySentence: touched !== null && stored !== null
      ? monthlySentence({ storedRule: stored, chosenFreq: touched.chosenFreq, freqTouched: touched.freq })
      : null,
    /** An unchanged count is the whole series' own; a typed one is sent as typed for both scopes. */
    countHint: touched === null || displayState.end.kind !== 'count' ? null
      : touched.end ? 'For this and following events, counted from this event.' : 'Counted from the first event of the series.',
  };
}
