import { useCallback, useMemo, useState } from 'react';
import type { CalendarViewEvent } from './calendarMappers';
import { segmentOnDate } from './calendarSegments';
import { buildHourScale, type FoldEdge } from './hourScale';
import { useOwnHours, useProfileHours } from './useOwnHours';

interface UseGridHoursArgs {
  company: { workStartHour: number; workEndHour: number };
  /** Another person whose calendar is on screen, or null for the caller's own. */
  viewedUserId: string | null;
  ianaTimeZone: string;
  openFocusedEventKey: (key: string) => void;
}

/**
 * The hours the week and day grids fold around, and which runs are folded. The grid follows the
 * person's own hours; Smart schedule and Rooms keep the company's. Another person's calendar folds
 * around the hours on their profile; the folds stay the caller's.
 */
export function useGridHours({ company, viewedUserId, ianaTimeZone, openFocusedEventKey }: UseGridHoursArgs) {
  const { hours: ownHours, prefs, toggleFold } = useOwnHours(company);
  const viewedHours = useProfileHours(viewedUserId);
  const { start: gridStartHour, end: gridEndHour } = viewedUserId
    ? (viewedHours ?? { start: company.workStartHour, end: company.workEndHour })
    : ownHours;

  // A run opened for a notification's event, on top of the saved folds; Fold puts it back.
  const [openedFor, setOpenedFor] = useState<Record<FoldEdge, boolean>>({ early: false, late: false });
  const foldedOffHours = useMemo(
    () => ({ early: prefs.folded.early && !openedFor.early, late: prefs.folded.late && !openedFor.late }),
    [prefs.folded, openedFor]
  );
  const onToggleFold = useCallback(
    (edge: FoldEdge) => {
      if (openedFor[edge]) setOpenedFor((o) => ({ ...o, [edge]: false }));
      else toggleFold(edge);
    },
    [openedFor, toggleFold]
  );
  // A focused event inside a folded run is not drawn: open its run first, so its popover has a block.
  const openFocused = useCallback(
    (key: string, match: CalendarViewEvent) => {
      const segment = segmentOnDate(match, match.date, ianaTimeZone);
      const edge = segment ? buildHourScale(gridStartHour, gridEndHour, foldedOffHours).isFolded(segment) : null;
      if (edge) setOpenedFor((o) => ({ ...o, [edge]: true }));
      openFocusedEventKey(key);
    },
    [ianaTimeZone, gridStartHour, gridEndHour, foldedOffHours, openFocusedEventKey]
  );

  return { gridStartHour, gridEndHour, foldedOffHours, onToggleFold, openFocused };
}
