import { useMemo, useState } from 'react';
import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import { useCalendarEvent } from '../../api/queries/useCalendar';
import type { SeriesStart } from '../../lib/rrule';
import { adjustRuleUntil } from '../../lib/rrule/until';
import type { SeriesCheck } from './useEventFormChecks';
import { isExceptionRow, isSeriesOccurrence, scopeTargetFor, type SeriesScope } from './recurrenceScope';
import { masterSeriesStart, resolveRowScope, scopedPatchRequest, type ResolvedScope, type ScopedPatch } from './scopedPatch';
import { keptRuleForScope, previewOfPatch, previewRule, type RulePreview, type ScopeDates } from './recurrencePreview';
import { seriesStartOfView, startInStoredZone } from './seriesStartShift';
import { shiftRuleForStart } from './ruleShift';
import { EMPTY_EDITS, storedRuleForCrossing, type SeriesRuleEdits } from './seriesRuleEdit';
import type { CalendarViewEvent } from './calendarMappers';

/** The series master row behind an occurrence, once loaded. */
export interface MasterSeries {
  masterId: string | null;
  master: EventResponse | null;
  masterStart: SeriesStart | null;
  isLoading: boolean;
  isError: boolean;
}

/** Loads the series master for an occurrence edit: its rule (for "all") and its start (for saves, checks and the preview). */
export function useMasterSeries({ enabled, open, editingEvent }: {
  enabled: boolean;
  open: boolean;
  editingEvent: CalendarViewEvent | null;
}) {
  const masterId = enabled && editingEvent !== null && isSeriesOccurrence(editingEvent)
    ? (editingEvent.seriesId ?? editingEvent.id)
    : null;
  const masterQuery = useCalendarEvent(masterId, { enabled: open && masterId !== null });
  const master = masterQuery.data ?? null;
  return {
    masterId,
    master,
    masterStart: master ? masterSeriesStart(master) : null,
    isLoading: masterQuery.isPending && master === null,
    isError: masterQuery.isError,
  } satisfies MasterSeries;
}

interface SeriesEditArgs {
  /** The gate: false keeps the form on its single-event path. */
  enabled: boolean;
  editingEvent: CalendarViewEvent | null;
  /** The per-part edits the repeat control holds (empty for an exception row, which shows no control). */
  edits?: SeriesRuleEdits | null;
  /** Whether any part of the rule differs from its base, as the repeat control judges it. */
  ruleTouched?: boolean;
  /** Whether the start fields moved from the occurrence's own start. */
  startTouched: boolean;
  /** The form's current start, from which the "all" series start is shifted. */
  formStart: SeriesStart;
  masterSeries: MasterSeries;
  /** The stored rule: the opened occurrence's own, or the master's for an exception row. */
  storedRule?: string | null;
  /** Whether the form books a room, which a rule's refusal depends on. */
  hasRoom: boolean;
  /** The new-event rule, for the room check when no series is being edited. */
  newRule?: string | null;
  /** The viewer's zone, used when a timed series switches to all-day. */
  viewerTimeZone?: string | null;
}

/**
 * Save and cancel for one occurrence of a series. Each scope is resolved once (start and rule,
 * see resolveRowScope); the PATCH, the validation, the room checks and both previews read that
 * one result. The dialog opens on save; `scopedFor` builds the PATCH from the resolution.
 */
export function useSeriesEdit({ enabled, editingEvent, edits, ruleTouched, startTouched, formStart, masterSeries, storedRule, hasRoom, newRule, viewerTimeZone }: SeriesEditArgs) {
  const seriesEdit = enabled && editingEvent !== null && isSeriesOccurrence(editingEvent) ? editingEvent : null;
  const [scopeOpen, setScopeOpen] = useState(false);
  const [pendingBody, setPendingBody] = useState<PatchEventRequest | null>(null);
  const occurrenceStart = seriesEdit ? seriesStartOfView(seriesEdit) : null;
  const stored = storedRule ?? null;
  const editsForResolve = edits ?? EMPTY_EDITS;
  const formKey = JSON.stringify(formStart);
  const occurrenceKey = JSON.stringify(occurrenceStart);
  const masterKey = JSON.stringify(masterSeries.masterStart);
  const storedKey = stored ?? '';

  const resolvedFor = (scope: SeriesScope): ResolvedScope | null => (seriesEdit ? resolveRowScope({
    row: seriesEdit,
    scope,
    formStart: JSON.parse(formKey) as SeriesStart,
    occurrenceStart: JSON.parse(occurrenceKey) as SeriesStart | null,
    masterStart: JSON.parse(masterKey) as SeriesStart | null,
    startTouched,
    storedRule: stored,
    hasRoom,
    edits: editsForResolve,
    viewerTimeZone,
  }) : null);

  const allResolved = useMemo(() => resolvedFor('all'), [seriesEdit, formKey, occurrenceKey, masterKey, storedKey, startTouched, hasRoom, editsForResolve, viewerTimeZone]);
  const followingResolved = useMemo(() => resolvedFor('following'), [seriesEdit, formKey, occurrenceKey, masterKey, storedKey, startTouched, hasRoom, editsForResolve, viewerTimeZone]);
  const baseStored = useMemo(
    () => (seriesEdit && stored !== null
      ? storedRuleForCrossing({
          storedRule: stored,
          formStart: JSON.parse(formKey) as SeriesStart,
          openedStart: JSON.parse(occurrenceKey) as SeriesStart | null,
          oldStart: JSON.parse(masterKey) as SeriesStart | null,
          viewerTimeZone,
          startTouched,
        }).rule
      : stored),
    [seriesEdit, stored, formKey, occurrenceKey, masterKey, viewerTimeZone, startTouched]
  );

  /** The parser's refusal for a scope under the form's current edits and start, or null. */
  const refusalFor = (scope: SeriesScope): string | null => {
    if (!seriesEdit || scope === 'this') return null;
    const resolved = scope === 'all' ? allResolved : followingResolved;
    if (resolved === null) return null;
    // Without the master a rule-carrying "following" cannot recount; its button is off instead.
    if (scope === 'following' && masterSeries.masterStart === null && resolved.carriesRule) return null;
    return resolved.refuse;
  };

  // The form error while a series is edited: only when both scopes are refused, or,
  // while the master has not loaded, when the rule is refused from the opened occurrence on.
  // An untouched rule never turns Save off: its refusals belong to the scope dialog.
  const formError = useMemo<string | null>(() => {
    if (!seriesEdit || !allResolved || !followingResolved || !ruleTouched) return null;
    if (masterSeries.masterStart !== null) {
      return allResolved.refuse !== null && followingResolved.refuse !== null ? followingResolved.refuse : null;
    }
    return followingResolved.refuse;
  }, [seriesEdit, allResolved, followingResolved, ruleTouched, masterSeries.masterStart]);

  // Before the master loads a changed rule has no "all" start, and the stored rule must not stand in for it.
  const allUnknown = ruleTouched && masterSeries.masterStart === null;

  const checkRuleFor = (scope: 'following' | 'all', resolved: ResolvedScope | null, instanceStart: string | null): string | null => {
    // A refused scope is never saved and its rule may not fit its start; the one date can still be checked.
    if (resolved?.refuse) return null;
    if (resolved?.rule) return resolved.rule;
    if (baseStored === null) return null;
    if (masterSeries.masterStart !== null && resolved?.start) {
      return keptRuleForScope({
        storedRule: baseStored,
        scope,
        start: resolved.start,
        masterStart: masterSeries.masterStart,
        instanceStart,
      });
    }
    // Before the master loads there is no tail rule to recount, so the check sends the stored
    // rule shifted to the form's start (weekday shifted with a moved date, UNTIL at the new
    // time). The server expands it from that start, so later dates sit at the moved wall-clock
    // time; sending no rule would expand the stored tail at the stored time instead.
    const shiftedStoredRule = (stored: string, from: SeriesStart, targetStart: SeriesStart): string => {
      const shifted = shiftRuleForStart(stored, from, targetStart);
      const rule = shifted.kind === 'shifted' ? shifted.rule : stored;
      return adjustRuleUntil(rule, from, targetStart) ?? rule;
    };
    if (scope === 'all') {
      if (!occurrenceStart) return baseStored;
      const formStored = startInStoredZone(JSON.parse(formKey) as SeriesStart, occurrenceStart);
      return shiftedStoredRule(baseStored, occurrenceStart, formStored);
    }
    if (resolved?.start && occurrenceStart && masterSeries.masterStart === null) {
      return shiftedStoredRule(baseStored, occurrenceStart, resolved.start);
    }
    return null;
  };

  /** The availability check before a scope is chosen: the "all" save, or "following" when "all" is refused. */
  const seriesCheck = useMemo<SeriesCheck | null>(() => {
    if (!seriesEdit) return newRule ? { rrule: newRule, excludeEventId: null, editScope: null, instanceStart: null } : null;
    const useFollowing = allUnknown || (allResolved?.refuse !== null && allResolved?.refuse !== undefined);
    const resolved = useFollowing ? followingResolved : allResolved;
    const scope: 'following' | 'all' = useFollowing ? 'following' : 'all';
    const target = scopeTargetFor(seriesEdit, scope);
    return {
      rrule: checkRuleFor(scope, resolved, target.instanceStart),
      excludeEventId: target.id,
      editScope: target.editScope,
      instanceStart: target.instanceStart,
      start: resolved?.start?.kind === 'timed' ? resolved.start : null,
    };
  }, [seriesEdit, allResolved, followingResolved, baseStored, newRule, allUnknown, masterKey, occurrenceKey, formKey]);

  /** The availability check for the scope that was sent, used after a 409. */
  const checkFor = (scope: SeriesScope): SeriesCheck | null => {
    if (!seriesEdit) return seriesCheck;
    const target = scopeTargetFor(seriesEdit, scope);
    const resolved = scope === 'all' ? allResolved : scope === 'following' ? followingResolved : resolvedFor('this');
    const start = resolved?.start?.kind === 'timed' ? resolved.start : null;
    if (scope === 'this' && isExceptionRow(seriesEdit)) {
      // No scope: the availability call rejects "this" without an instanceStart, and the exception row
      // itself is the hold the edit replaces.
      return { rrule: null, excludeEventId: seriesEdit.id, editScope: null, instanceStart: null, start };
    }
    return {
      rrule: scope === 'this' ? null : checkRuleFor(scope, resolved, target.instanceStart),
      excludeEventId: target.id,
      editScope: scope,
      instanceStart: target.instanceStart,
      start,
    };
  };

  const scopedFor = (scope: SeriesScope): ScopedPatch | null => {
    if (!seriesEdit || !pendingBody) return null;
    const resolved = scope === 'all' ? allResolved : scope === 'following' ? followingResolved : null;
    return scopedPatchRequest({
      body: pendingBody,
      row: seriesEdit,
      scope,
      occurrenceStart,
      resolution: resolved,
    });
  };

  /** What one scope would save: its dates from the PATCH `scopedFor` builds, or the refusal that stops it. */
  const scopeDatesFor = (scope: SeriesScope): ScopeDates => {
    const req = scopedFor(scope);
    return { dates: req ? previewOfPatch(req.body, scope, masterSeries.master) : null, refusal: refusalFor(scope) };
  };

  /** The dates of every scope, while the scope dialog is open; null otherwise. */
  const scopeDates: Record<SeriesScope, ScopeDates> | null = scopeOpen && seriesEdit !== null && pendingBody !== null
    ? { this: scopeDatesFor('this'), following: scopeDatesFor('following'), all: scopeDatesFor('all') }
    : null;

  /** The form preview list: the dates the "all" save sends, hidden while refused or unloaded. */
  const allPreview = useMemo<RulePreview | null>(() => {
    if (!seriesEdit || !allResolved || masterSeries.masterStart === null || allResolved.refuse !== null || allResolved.start === null) return null;
    const rule = allResolved.rule ?? (baseStored === null ? null : keptRuleForScope({
      storedRule: baseStored,
      scope: 'all',
      start: allResolved.start,
      masterStart: masterSeries.masterStart,
      instanceStart: null,
    }));
    return rule === null ? null : previewRule(rule, allResolved.start);
  }, [seriesEdit, allResolved, masterSeries.masterStart, baseStored]);

  const loadReason = masterSeries.isError ? 'The series could not be loaded.' : 'Loading the series…';
  /** Why "All events" is off: the series start has not loaded, or failed to. */
  const allDisabledReason = !seriesEdit ? null : masterSeries.isError || masterSeries.isLoading ? loadReason : null;
  /** Why "This and following events" is off: a rule-carrying save cannot recount without the master. */
  const followingDisabledReason = !seriesEdit || !followingResolved?.carriesRule || masterSeries.masterStart !== null || (!masterSeries.isError && !masterSeries.isLoading) ? null : loadReason;

  return {
    seriesEdit,
    seriesCheck,
    checkFor,
    scopedFor,
    refusalFor,
    formError,
    scopeDates,
    allPreview,
    scopeOpen,
    setScopeOpen,
    /** Holds the body until a scope is chosen. */
    askScope: (body: PatchEventRequest) => {
      setPendingBody(body);
      setScopeOpen(true);
    },
    masterStart: masterSeries.masterStart,
    occurrenceStart,
    allStart: allResolved?.start ?? null,
    allDisabledReason,
    followingDisabledReason,
  };
}
