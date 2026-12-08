import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import type { Transport, TransportRequest } from '../../api/http';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../api/RuntimeProvider';
import { noopWs } from '../../api/ws';
import { useAchilles } from '../../store/AchillesContext';
import { callsAvailable } from './callsAvailable';
import { CallsContext, idleCallsValue, type CallsValue } from './callsContext';
import { createCallStore, type CallStore } from './state/callStore';
import { clientId } from './state/clientId';

/**
 * Owns the call store for one runtime, user and session epoch, and provides it to the calls UI.
 * A persona switch or demo reset makes a new store, and the old one stops, dropping its responses.
 */
export function CallsProvider({ children }: { children: ReactNode }) {
  const runtime = useRuntime();
  const access = useAccess();
  const epoch = useSessionEpoch();
  const { currentUser } = useAchilles();
  const chatQueryClient = useChatQueryClient();
  // forFeature returns a new object on every call, so the store reads the latest one through a ref
  // instead of depending on its identity.
  const featureTransport = useFeatureTransport('calls');
  const transportRef = useRef<Transport>(featureTransport);
  transportRef.current = featureTransport;
  const ws = runtime.ws ?? noopWs;
  const available = callsAvailable(access);
  const userId = currentUser.id;

  const store = useMemo<CallStore | null>(() => {
    if (!available) return null;
    return createCallStore({
      ws,
      transport: {
        request: <T,>(req: TransportRequest) => transportRef.current.request<T>(req),
      },
      userId,
      clientId,
      onCallChanged: (conversationId) => {
        void chatQueryClient.invalidateQueries({ queryKey: chatKeys.conversations(epoch) });
        if (conversationId) {
          void chatQueryClient.invalidateQueries({ queryKey: chatKeys.messages(epoch, conversationId) });
        }
      },
      onError: (err) => toast.error(formatMutationError(err)),
    });
  }, [available, ws, userId, epoch, chatQueryClient]);

  useEffect(() => {
    if (!store) return;
    store.start();
    return () => store.stop();
  }, [store]);

  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : () => {}),
    [store]
  );
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot() : idleCallsValue.state),
    [store]
  );
  const state = useSyncExternalStore(subscribe, getSnapshot);

  const value = useMemo<CallsValue>(() => {
    if (!store) return idleCallsValue;
    return {
      available: true,
      state,
      start: (conversationId, mediaKind) => store.startCall(conversationId, mediaKind),
      accept: (callId, opts) => store.accept(callId, opts),
      decline: (callId) => store.decline(callId),
      cancel: (callId) => store.cancel(callId),
      leave: (callId) => store.leave(callId),
      rejoin: () => store.rejoin(),
      mediaConnected: (callId) => store.mediaConnected(callId),
      dismiss: () => store.dismiss(),
      refresh: () => store.refresh(),
    };
  }, [store, state]);

  return <CallsContext.Provider value={value}>{children}</CallsContext.Provider>;
}
