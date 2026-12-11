import { formatShortDate } from '../../lib/schedule';

/** The cancellation fields a wire event or view event may carry; both by-fields are null on a live event. */
export interface CancelledFields {
  cancelledAt: string | null;
  cancelledById: string | null;
  cancelledByDisplayName: string | null;
}

/** True when the event has been cancelled, so views strike it through and live-only consumers skip it. */
export function isCancelledEvent(event: Pick<CancelledFields, 'cancelledAt'>): boolean {
  return event.cancelledAt !== null;
}

/** The live events of a list that may also carry cancelled ones. */
export function liveEvents<T extends Pick<CancelledFields, 'cancelledAt'>>(events: readonly T[]): T[] {
  return events.filter((event) => !isCancelledEvent(event));
}

/** "Cancelled by {name} on {date}", or "Cancelled on {date}" when no name was recorded. */
export function cancelledByLine(event: CancelledFields): string | null {
  if (event.cancelledAt === null) return null;
  const on = formatShortDate(event.cancelledAt.slice(0, 10));
  return event.cancelledByDisplayName
    ? `Cancelled by ${event.cancelledByDisplayName} on ${on}`
    : `Cancelled on ${on}`;
}

/** Muted chip classes for a cancelled event; replaces the colour tone so it reads as inactive. */
export const CANCELLED_CHIP_CLASS = 'border border-border bg-muted text-muted-foreground';
