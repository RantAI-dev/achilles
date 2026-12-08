import { useMemo, useState } from 'react';
import type { PatchEventRequest } from '../../api/clients/calendar';
import { useCalendarEvent } from '../../api/queries/useCalendar';
import type { SeriesCheck } from './useEventFormChecks';
import { isSeriesOccurrence, scopeTargetFor, type SeriesScope } from './recurrenceScope';
import { scopedPatchRequest, type ScopedPatch } from './scopedPatch';
import type { CalendarViewEvent } from './calendarMappers';

interface SeriesEditArgs {
  /** The gate: false keeps the form on its single-event path. */
  enabled: boolean;
  open: boolean;
  editingEvent: CalendarViewEvent | null;
  /** The rule the repeat control built, and whether it moved away from the stored one. */
  rule: string | null;
  ruleChanged: boolean;
  /** Whether the start fields moved from the occurrence's own start. */
  startTouched: boolean;
}

/**
 * Save and cancel for one occurrence of a series: which row to address, which scope to send, and the
 * room check that goes with each scope. The dialog opens on save; `scopedFor` builds the PATCH.
 */
export function useSeriesEdit({ enabled, open, editingEvent, rule, ruleChanged, startTouched }: SeriesEditArgs) {
  const seriesEdit = enabled && editingEvent !== null && isSeriesOccurrence(editingEvent) ? editingEvent : null;
  const masterId = seriesEdit ? (seriesEdit.seriesId ?? seriesEdit.id) : null;
  const masterQuery = useCalendarEvent(masterId, { enabled: open && masterId !== null });
  const [scopeOpen, setScopeOpen] = useState(false);
  const [pendingBody, setPendingBody] = useState<PatchEventRequest | null>(null);

  /** The availability check before a scope is chosen: the whole series, with its own holds excluded. */
  const seriesCheck = useMemo<SeriesCheck | null>(() => {
    if (seriesEdit) return { rrule: rule, excludeEventId: masterId, editScope: 'all', instanceStart: null };
    return rule ? { rrule: rule, excludeEventId: null, editScope: null, instanceStart: null } : null;
  }, [seriesEdit, masterId, rule]);

  /** The availability check for the scope that was sent, used after a 409. */
  const checkFor = (scope: SeriesScope): SeriesCheck | null => {
    if (!seriesEdit) return seriesCheck;
    const target = scopeTargetFor(seriesEdit, scope);
    return {
      rrule: scope !== 'this' && ruleChanged ? rule : null,
      excludeEventId: target.id,
      editScope: scope,
      instanceStart: target.instanceStart,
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
      master: masterQuery.data ?? null,
      startTouched,
    });
  };

  return {
    seriesEdit,
    seriesCheck,
    checkFor,
    scopedFor,
    scopeOpen,
    setScopeOpen,
    /** Holds the body until a scope is chosen. */
    askScope: (body: PatchEventRequest) => {
      setPendingBody(body);
      setScopeOpen(true);
    },
  };
}
