import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { canOfferCall } from '../calls/callAvailability';
import { isCallBusy, useCalls } from '../calls/callsContext';
import { useOpenChatDm } from '../chat/useOpenChatDm';

/** One action on a person; `run` is absent when the caller's role or the features do not allow it. */
export interface PersonAction {
  run?: () => void;
  disabled?: boolean;
}

export interface PersonActions {
  message: PersonAction;
  call: PersonAction;
  email: PersonAction;
  calendar: PersonAction;
}

/**
 * What a contact row and the profile panel can do with a person: message, call, email, open their
 * calendar. Each one follows the same feature gates as the rest of the app, and nothing that reaches
 * out to the person is offered on your own row.
 */
export function usePersonActions(person: { id: string; email: string } | null): PersonActions {
  const { currentUser, openComposeMail, navigateToEntity } = useAchilles();
  const { canAccess } = useAccess();
  const openChatDm = useOpenChatDm();
  const calls = useCalls();
  const other = !!person && person.id !== currentUser.id;

  const message: PersonAction = other && canAccess('chat') ? { run: () => void openChatDm(person.id, 'dm') } : {};
  const call: PersonAction =
    other && calls.available
      ? {
          disabled: isCallBusy(calls.state.phase),
          run: () =>
            void (async () => {
              const conversation = await openChatDm(person.id, 'dm');
              if (conversation && canOfferCall(conversation)) await calls.start(conversation.id, 'audio');
            })(),
        }
      : {};
  const email: PersonAction = other && canAccess('mail') ? { run: () => openComposeMail(person.email) } : {};
  const calendar: PersonAction =
    other && canAccess('calendar')
      ? {
          run: () => {
            // The store is set before the Calendar opens, so it mounts already overlaying this person.
            useCalendarUiStore.getState().viewUserCalendar(person.id);
            navigateToEntity('calendar');
          },
        }
      : {};
  return { message, call, email, calendar };
}
