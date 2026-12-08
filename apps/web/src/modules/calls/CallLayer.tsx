import { useEffect } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { CallOverlay } from './CallOverlay';
import { overlayViewOf } from './callOverlayView';
import { useCallPeople } from './useCallPeople';
import { useCalls } from './callsContext';
import { startRingTone } from './ringTone';

/** Mounted once in the shell, outside <main>, so a ring survives module navigation. */
export function CallLayer() {
  const calls = useCalls();
  const { currentUser } = useAchilles();
  const people = useCallPeople();
  const view = overlayViewOf({
    state: calls.state,
    userId: currentUser.id,
    nameOf: people.nameOf,
    groupNameOf: people.groupNameOf,
  });
  const loudRing = view?.kind === 'incoming' && !view.silent;

  useEffect(() => {
    if (!loudRing) return;
    return startRingTone();
  }, [loudRing]);

  return (
    <CallOverlay
      view={view}
      userOf={people.userOf}
      actions={{
        accept: (callId, opts) => void calls.accept(callId, opts),
        decline: (callId) => void calls.decline(callId),
        cancel: (callId) => void calls.cancel(callId),
        dismiss: calls.dismiss,
      }}
    />
  );
}
