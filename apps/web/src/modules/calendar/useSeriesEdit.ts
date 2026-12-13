import { useMemo, useState } from 'react';
import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import { useCalendarEvent } from '../../api/queries/useCalendar';
import type { SeriesStart } from '../../lib/rrule';
import type { SeriesCheck } from './useEventFormChecks';
import { isExceptionRow, isSeriesOccurrence, scopeTargetFor, type SeriesScope } from './recurrenceScope';
import { masterSeriesStart, scopedPatchRequest, scopedStartForScope, shiftBasisForScope, validateScopedRule, type ScopedPatch } from './scopedPatch';
import { previewOfPatch, type ScopeDates } from './recurrencePreview';
import { effectiveRuleForScope } from './ruleShift';
import { seriesStartOfView, startInStoredZone } from './seriesStartShift';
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
  /** The rule the repeat control built, and whether it moved away from the stored one. */
  rule: string | null;
  ruleChanged: boolean;
  /** Whether the start fields moved from the occurrence's own start. */
  startTouched: boolean;
  /** The form's current start, from which the "all" series start is shifted. */
  formStart: SeriesStart;
  masterSeries: MasterSeries;
  /** The stored rule, so checks and scoped saves send the rule shifted to a moved date. */
  storedRule?: string | null;
  /** Whether the form books a room, which a rule's refusal depends on. */
  hasRoom: boolean;
}

/**
 * Save and cancel for one occurrence of a series: which row to address, which scope to send, and the
 * room check that goes with each scope. The dialog opens on save; `scopedFor` builds the PATCH.
 */
export function useSeriesEdit({ enabled, editingEvent, rule, ruleChanged, startTouched, formStart, masterSeries, storedRule, hasRoom }: SeriesEditArgs) {
  const seriesEdit = enabled && editingEvent !== null && isSeriesOccurrence(editingEvent) ? editingEvent : null;
  const masterId = masterSeries.masterId;
  const [scopeOpen, setScopeOpen] = useState(false);
  const [pendingBody, setPendingBody] = useState<PatchEventRequest | null>(null);
  const occurrenceStart = seriesEdit ? seriesStartOfView(seriesEdit) : null;
  const occurrenceKey = JSON.stringify(occurrenceStart);
  const stored = storedRule ?? null;
  const allStart = scopedStartForScope({ scope: 'all', formStart, occurrenceStart, masterStart: masterSeries.masterStart, movedInstance: seriesEdit && isExceptionRow(seriesEdit) ? seriesEdit.recurrenceInstanceStart : null, startTouched, ruleChanged, storedRule: stored });
  const allStartKey = JSON.stringify(allStart);
  // Rule shifts are read from the form date in the series zone, not the (possibly kept) series start.
  const formStoredStart = startInStoredZone(formStart, masterSeries.masterStart ?? occurrenceStart, occurrenceStart);
  const formStoredKey = JSON.stringify(formStoredStart);

  const effectiveFor = (scope?: SeriesScope, instanceKey?: string | null) => {
    const basis = shiftBasisForScope({
      formStart, occurrenceStart, masterStart: masterSeries.masterStart,
      movedInstance: seriesEdit && isExceptionRow(seriesEdit) ? seriesEdit.recurrenceInstanceStart : null,
    });
    return effectiveRuleForScope({
      storedRule: stored, builtRule: rule, ruleChanged,
      occurrenceStart: basis.occurrenceStart, effectiveStart: basis.effectiveStart,
      following: scope === 'following' && masterSeries.masterStart !== null && instanceKey ? { masterStart: masterSeries.masterStart, instanceKey } : null,
    });
  };

  /** The availability check before a scope is chosen: the whole series, with its own holds excluded. */
  const seriesCheck = useMemo<SeriesCheck | null>(() => {
    const parsed = JSON.parse(allStartKey) as SeriesStart | null;
    if (seriesEdit) {
      const effective = effectiveFor();
      return { rrule: effective.rule ?? stored ?? rule, excludeEventId: masterId, editScope: 'all', instanceStart: null, start: parsed?.kind === 'timed' ? parsed : null };
    }
    return rule ? { rrule: rule, excludeEventId: null, editScope: null, instanceStart: null } : null;
  }, [seriesEdit, masterId, rule, ruleChanged, stored, allStartKey, occurrenceKey, formStoredKey]);

  /** The availability check for the scope that was sent, used after a 409. */
  const checkFor = (scope: SeriesScope): SeriesCheck | null => {
    if (!seriesEdit) return seriesCheck;
    const target = scopeTargetFor(seriesEdit, scope);
    const sent = scopedStartForScope({
      scope, formStart, occurrenceStart, masterStart: masterSeries.masterStart,
      movedInstance: isExceptionRow(seriesEdit) ? seriesEdit.recurrenceInstanceStart : null,
      startTouched, ruleChanged, storedRule: stored,
    });
    const start = sent?.kind === 'timed' ? sent : null;
    if (scope === 'this' && isExceptionRow(seriesEdit)) {
      // No scope: the availability call rejects "this" without an instanceStart, and the exception row
      // itself is the hold the edit replaces.
      return { rrule: null, excludeEventId: seriesEdit.id, editScope: null, instanceStart: null, start };
    }
    return {
      rrule: scope === 'this' ? null : effectiveFor(scope, target.instanceStart).rule,
      excludeEventId: target.id,
      editScope: scope,
      instanceStart: target.instanceStart,
      start,
    };
  };

  const scopedFor = (scope: SeriesScope): ScopedPatch | null => {
    if (!seriesEdit || !pendingBody) return null;
    return scopedPatchRequest({
      body: pendingBody,
      row: seriesEdit,
      scope,
      rule,
      ruleChanged,
      master: masterSeries.master,
      occurrenceStart,
      startTouched,
      storedRule: stored,
    });
  };

  /** The parser's refusal for a scope under the form's current rule and start, or null. */
  const refusalFor = (scope: SeriesScope): string | null => {
    if (!seriesEdit) return null;
    return validateScopedRule({
      scope, rule, ruleChanged, startTouched, formStart, occurrenceStart, masterStart: masterSeries.masterStart, hasRoom,
      storedRule: stored, movedInstance: isExceptionRow(seriesEdit) ? seriesEdit.recurrenceInstanceStart : null,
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

  /** Why "All events" is off: the series start has not loaded, or failed to. */
  const allDisabledReason = !seriesEdit
    ? null
    : masterSeries.isError
      ? 'The series could not be loaded.'
      : masterSeries.isLoading
        ? 'Loading the series…'
        : null;

  return {
    seriesEdit,
    seriesCheck,
    checkFor,
    scopedFor,
    refusalFor,
    scopeDates,
    scopeOpen,
    setScopeOpen,
    /** Holds the body until a scope is chosen. */
    askScope: (body: PatchEventRequest) => {
      setPendingBody(body);
      setScopeOpen(true);
    },
    masterStart: masterSeries.masterStart,
    occurrenceStart,
    allStart,
    allDisabledReason,
  };
}
