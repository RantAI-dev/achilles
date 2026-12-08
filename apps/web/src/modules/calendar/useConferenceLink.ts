import { isApiError, formatMutationError } from '../../api/errors';
import { useAddEventConference, useRemoveEventConference } from '../../api/queries/useCalendar';
import { useAchilles } from '../../store/AchillesContext';

export const MEETINGS_UNAVAILABLE_TOAST =
  'Event saved without an Achilles Meeting: meetings are not available on this server right now.';

/**
 * Adds or removes an event's Achilles Meeting after the event itself is saved. The event is never
 * rolled back: a failure only shows a toast. Only the changed side is called.
 */
export function useConferenceLink() {
  const { showToast } = useAchilles();
  const addConference = useAddEventConference();
  const removeConference = useRemoveEventConference();

  return async function syncConference(eventId: string, want: boolean, had: boolean): Promise<void> {
    if (want === had) return;
    if (!want) {
      try {
        await removeConference.mutateAsync(eventId);
      } catch (err) {
        showToast('Event saved, but the Achilles Meeting could not be removed.', formatMutationError(err), 'info');
      }
      return;
    }
    try {
      await addConference.mutateAsync(eventId);
    } catch (err) {
      if (isApiError(err) && err.status === 503 && err.code === 'unavailable') {
        showToast(MEETINGS_UNAVAILABLE_TOAST, undefined, 'info');
      } else {
        showToast('Event saved, but the Achilles Meeting could not be added.', formatMutationError(err), 'info');
      }
    }
  };
}
