import { useAccess } from '../../api/AccessProvider';

/**
 * The repeat control and the scope dialogs show only when `calendar.recurrence` is served by the same
 * door as `calendar` (docs/cutover.md). Otherwise the form behaves as it did before recurrence.
 */
export function useRecurrenceEnabled(): boolean {
  const { route } = useAccess();
  const recurrence = route('calendar.recurrence');
  return recurrence !== 'hidden' && recurrence === route('calendar');
}
