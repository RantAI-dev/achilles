import { useEffect, useMemo, useRef, useState } from 'react';
import type { SeriesStart } from '../../lib/rrule';
import { buildRepeatRule, type RepeatState } from './recurrenceRule';
import { previewRule, type RulePreview } from './recurrencePreview';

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
}

/**
 * The repeat control's state, the rule it builds (or the message that stops submit), and the preview.
 * `changed` tells an edit whether the rule moved away from the stored one.
 */
export function useRecurrenceForm({ open, openingKey, initial, start, previewStart, hasRoom }: RecurrenceFormArgs) {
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

  const startKey = JSON.stringify(start);
  const altKey = JSON.stringify(previewStart ?? null);
  // An occurrence edit can send the series start ("all") or its own ("following"); a rule valid from
  // either may be saved, and the scope dialog checks it against the start of the scope chosen.
  const built = useMemo(() => {
    const own = buildRepeatRule(state, JSON.parse(startKey) as SeriesStart, hasRoom);
    const alt = JSON.parse(altKey) as SeriesStart | null;
    if (own.ok || alt === null || altKey === startKey) return own;
    const fromSeries = buildRepeatRule(state, alt, hasRoom);
    return fromSeries.ok ? fromSeries : own;
  }, [state, startKey, altKey, hasRoom]);
  const rule = built.ok ? built.rule : null;
  const error = built.ok ? null : built.message;
  const previewKey = altKey;
  const preview = useMemo<RulePreview | null>(
    () => (rule === null ? null : previewRule(rule, (previewStart ?? JSON.parse(startKey) as SeriesStart))),
    [rule, startKey, previewStart, previewKey]
  );

  return {
    state,
    setState,
    rule,
    error,
    preview,
    changed: !sameRepeatState(state, appliedInitial),
  };
}
