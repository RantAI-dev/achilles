import { useAccess } from '../../api/AccessProvider';

/**
 * The answer bar, propose-time form, attendee list, reminder field and Achilles Meeting switch show only
 * when `calendar.rsvp` is served by the same door as `calendar` (docs/cutover.md). Otherwise the
 * calendar behaves as it did before RSVP.
 */
export function useRsvpEnabled(): boolean {
  const { route } = useAccess();
  const rsvp = route('calendar.rsvp');
  return rsvp !== 'hidden' && rsvp === route('calendar');
}
