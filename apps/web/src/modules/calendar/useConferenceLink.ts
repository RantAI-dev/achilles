import { isApiError, formatMutationError } from '../../api/errors';
import { useAddEventConference, useAddEventOccurrenceConference, useRemoveEventConference } from '../../api/queries/useCalendar';
import { useAchilles } from '../../store/AchillesContext';
import type { ConferenceEditPlan } from './conferenceEdit';

export const MEETINGS_UNAVAILABLE_TOAST =
  'Event saved without an Achilles Meeting: meetings are not available on this server right now.';

/**
 * Runs the follow-up call a `conferenceEditPlan` allows after the event itself is saved. The event is
 * never rolled back: a failure only shows a toast, except a strict 400, which the form must show.
 */
export function useConferenceLink() {
  const { showToast } = useAchilles();
  const addConference = useAddEventConference();
  const addOccurrenceConference = useAddEventOccurrenceConference();
  const removeConference = useRemoveEventConference();

  return async function syncConference(
    plan: ConferenceEditPlan,
    targets: { masterId: string; savedId: string; instanceStart?: string | null }
  ): Promise<void> {
    const followUp = plan.followUp;
    if (followUp.kind === 'none' || followUp.kind === 'delete-saved-if-linked') return;
    const eventId = followUp.target === 'master' || followUp.target === 'occurrence' ? targets.masterId : targets.savedId;
    if (followUp.kind === 'delete') {
      try {
        await removeConference.mutateAsync(eventId);
      } catch (err) {
        showToast('Event saved, but the Achilles Meeting could not be removed.', formatMutationError(err), 'info');
      }
      return;
    }
    try {
      if (followUp.target === 'occurrence') {
        await addOccurrenceConference.mutateAsync({ id: eventId, instanceStart: targets.instanceStart ?? '' });
      } else {
        await addConference.mutateAsync(eventId);
      }
    } catch (err) {
      if (followUp.strict400 && isApiError(err) && err.status === 400) throw err;
      if (isApiError(err) && err.status === 503 && err.code === 'unavailable') {
        showToast(MEETINGS_UNAVAILABLE_TOAST, undefined, 'info');
      } else {
        showToast('Event saved, but the Achilles Meeting could not be added.', formatMutationError(err), 'info');
      }
    }
  };
}
