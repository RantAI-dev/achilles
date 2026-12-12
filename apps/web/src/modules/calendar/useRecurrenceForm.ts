import { useEffect, useMemo, useRef, useState } from 'react';
import type { SeriesStart } from '../../lib/rrule';
import { buildRepeatRule, isoWeekdayOf, seriesStartDate, type RepeatState } from './recurrenceRule';
import { previewRule, type RulePreview } from './recurrencePreview';
import { shiftRuleForStart } from './ruleShift';

export function sameRepeatState(a: RepeatState, b: RepeatState): boolean {
  if (a.freq !== b.freq || a.interval !== b.interval) return false;
  if (a.end.kind !== b.end.kind) return false;
  if (a.end.kind === 'count' && b.end.kind === 'count' && a.end.count !== b.end.count) return false;
  if (a.end.kind === 'until' && b.end.kind === 'until' && a.end.date !== b.end.date) return false;
  const wa = [...a.weekdays].sort((x, y) => x - y).join(',');
  const wb = [...b.weekdays].sort((x, y) => x - y).join(',');
  return wa === wb;
}

interface RecurrenceFormArgs {
  open: boolean;
  /** The opening this form belongs to; the initial rule applies once per opening, never per data change. */
  openingKey: string;
  /** The state the control opens with: the stored rule of a series, or the default for a new event. */
  initial: RepeatState;
  start: SeriesStart;
  /** The start the preview expands from: the series start for an occurrence edit, as "all" would send. */
  previewStart?: SeriesStart | null;
  hasRoom: boolean;
  /** The stored rule being edited, so a moved date can move the rule under an untouched control. */
  storedRule?: string | null;
  /** The opened occurrence's own start, as the form showed it before any edit. */
  occurrenceStart?: SeriesStart | null;
}

/**
 * The repeat control's state, the rule it builds (or the message that stops submit), and the preview.
 * `changed` tells an edit whether the rule moved away from the stored one. When the control was not
 * touched but the date moved, the rule that will be sent is the stored rule shifted to the new date
 * (see ruleShift.ts): chips (`displayState`) and preview show that rule, not the stored one.
 */
export function useRecurrenceForm({ open, openingKey, initial, start, previewStart, hasRoom, storedRule, occurrenceStart }: RecurrenceFormArgs) {
  const [state, setState] = useState<RepeatState>(initial);
  // The opening's initial, not the live one: after midnight the default start rolls, and an
  // untouched rule must still read as unchanged against what this opening filled.
  const [appliedInitial, setAppliedInitial] = useState<RepeatState>(initial);
  const initialKey = JSON.stringify(initial);

  // The initial rule applies once per opening; a later change of `initial` — the midnight roll of
  // the default start, or a refetch — must not wipe the rule the user is editing.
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
    setState(applied);
  }, [open, openingKey, initialKey]);

  const changed = !sameRepeatState(state, appliedInitial);
  const startKey = JSON.stringify(start);
  const altKey = JSON.stringify(previewStart ?? null);
  const occurrenceKey = JSON.stringify(occurrenceStart ?? null);
  const stored = storedRule ?? null;
  // An occurrence edit can send the series start ("all") or its own ("following"); a rule valid from
  // either may be saved, and the scope dialog checks it against the start of the scope chosen.
  const built = useMemo(() => {
    const startParsed = JSON.parse(startKey) as SeriesStart;
    const altParsed = JSON.parse(altKey) as SeriesStart | null;
    const occurrenceParsed = JSON.parse(occurrenceKey) as SeriesStart | null;
    if (!changed && stored !== null && occurrenceParsed !== null) {
      const following = shiftRuleForStart(stored, occurrenceParsed, startParsed);
      if (following.kind === 'shifted') return { ok: true as const, rule: following.rule };
      if (following.kind === 'unchanged') return { ok: true as const, rule: stored };
      const previewParsed = altParsed ?? startParsed;
      const fromSeries = shiftRuleForStart(stored, occurrenceParsed, previewParsed);
      if (fromSeries.kind === 'shifted') return { ok: true as const, rule: fromSeries.rule };
      if (fromSeries.kind === 'unchanged') return { ok: true as const, rule: stored };
      // Untouched control: never block submit here. "This event" needs no rule; "all" and
      // "following" are refused with this message by validateScopedRule in the scope dialog.
      return { ok: true as const, rule: null };
    }
    const own = buildRepeatRule(state, startParsed, hasRoom);
    if (own.ok || altParsed === null || altKey === startKey) return own;
    const fromSeries = buildRepeatRule(state, altParsed, hasRoom);
    return fromSeries.ok ? fromSeries : own;
  }, [state, changed, stored, occurrenceKey, startKey, altKey, hasRoom]);
  const rule = built.ok ? built.rule : null;
  const error = built.ok ? null : built.message;
  const preview = useMemo<RulePreview | null>(() => {
    if (rule === null) return null;
    const startParsed = JSON.parse(startKey) as SeriesStart;
    const altParsed = JSON.parse(altKey) as SeriesStart | null;
    const effectiveStart = altParsed ?? startParsed;
    let raw = rule;
    const occurrenceParsed = JSON.parse(occurrenceKey) as SeriesStart | null;
    if (!changed && stored !== null && occurrenceParsed !== null) {
      const shifted = shiftRuleForStart(stored, occurrenceParsed, effectiveStart);
      if (shifted.kind === 'shifted') raw = shifted.rule;
      else if (shifted.kind === 'unchanged') raw = stored;
    }
    return previewRule(raw, effectiveStart);
  }, [rule, changed, stored, occurrenceKey, startKey, altKey]);

  const displayState = useMemo(() => {
    if (changed || stored === null || state.freq !== 'weekly') return state;
    const occurrenceParsed = JSON.parse(occurrenceKey) as SeriesStart | null;
    if (occurrenceParsed === null) return state;
    const startParsed = JSON.parse(startKey) as SeriesStart;
    if (shiftRuleForStart(stored, occurrenceParsed, startParsed).kind !== 'shifted') return state;
    const occurrenceWeekday = isoWeekdayOf(seriesStartDate(occurrenceParsed));
    const newWeekday = isoWeekdayOf(seriesStartDate(startParsed));
    const weekdays = [...new Set(state.weekdays.map((w) => (w === occurrenceWeekday ? newWeekday : w)))].sort(
      (a, b) => a - b
    );
    const same = weekdays.length === state.weekdays.length && weekdays.every((w, i) => w === [...state.weekdays].sort((a, b) => a - b)[i]);
    return same ? state : { ...state, weekdays };
  }, [state, changed, stored, occurrenceKey, startKey]);

  return {
    state,
    displayState,
    setState,
    rule,
    error,
    preview,
    changed,
  };
}
