import { useEffect, useReducer } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { CallDock } from './CallDock';
import { CallOverlay } from './CallOverlay';
import { overlayViewOf, titleOfCall } from './callOverlayView';
import { useCallPeople } from './useCallPeople';
import { useCalls } from './callsContext';
import { startRingTone } from './ringTone';
import { INITIAL_CALL_VIEW, callViewReducer } from './state/callView';
import { setActiveCallWindowCorner } from './state/callWindowCorner';

/** Mounted once in the shell, outside <main>, so a ring or a call survives module navigation. */
export function CallLayer() {
  const calls = useCalls();
  const { currentUser } = useAchilles();
  const people = useCallPeople();
  const { state } = calls;
  const callView = overlayViewOf({
    state,
    userId: currentUser.id,
    nameOf: people.nameOf,
    groupNameOf: people.groupNameOf,
  });
  const loudRing = callView?.kind === 'incoming' && !callView.silent;
  const ringing = callView?.kind === 'incoming' || callView?.kind === 'waiting';

  // Expanded or floating, and the corner. Held here, which never unmounts, so a module change keeps it.
  const [viewState, dispatchView] = useReducer(callViewReducer, INITIAL_CALL_VIEW);
  const callId = state.call?.id ?? null;
  useEffect(() => {
    dispatchView({ type: 'reset' });
  }, [callId]);

  useEffect(() => {
    if (!loudRing) return;
    return startRingTone();
  }, [loudRing]);

  const call = state.call;
  const dockPhase =
    state.phase === 'connecting' || state.phase === 'live' || state.phase === 'rejoinable' ? state.phase : null;

  // A meeting window seen from another module sits away from this corner while the window floats.
  useEffect(() => {
    setActiveCallWindowCorner(call && dockPhase && viewState.mode === 'floating' ? viewState.corner : null);
    return () => setActiveCallWindowCorner(null);
  }, [call, dockPhase, viewState]);

  return (
    <>
      <CallOverlay
        view={callView}
        userOf={people.userOf}
        actions={{
          accept: (callId, opts) => void calls.accept(callId, opts),
          decline: (callId) => void calls.decline(callId),
          cancel: (callId) => void calls.cancel(callId),
          dismiss: calls.dismiss,
        }}
      />
      {call && dockPhase && (
        <CallDock
          key={call.id}
          call={call}
          phase={dockPhase}
          userId={currentUser.id}
          title={titleOfCall(call, currentUser.id, people.nameOf, people.groupNameOf)}
          owned={state.ownedCallIds.includes(call.id)}
          audioOnly={state.audioOnlyCallIds.includes(call.id)}
          rejoinNonce={state.rejoinRequest?.callId === call.id ? state.rejoinRequest.nonce : null}
          onMediaConnected={calls.mediaConnected}
          onRejoin={calls.rejoin}
          onHangUp={calls.leave}
          onRefresh={calls.refresh}
          view={viewState}
          onViewChange={dispatchView}
          ringing={ringing}
        />
      )}
    </>
  );
}
