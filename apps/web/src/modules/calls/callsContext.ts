import { createContext, useContext } from 'react';
import type { Call, CallMediaKind } from '../../api/clients/calls';
import { initialCallState, type CallPhase } from './state/callRing';
import type { CallStoreSnapshot } from './state/callStore';

/** What the calls UI reads and calls. CallsProvider fills it from the call store; tests pass a fake. */
export interface CallsValue {
  /** False on a door without calls: nothing renders and every call button stays hidden. */
  available: boolean;
  state: CallStoreSnapshot;
  start(conversationId: string, mediaKind: CallMediaKind): Promise<Call | null>;
  accept(callId: string, opts?: { audioOnly?: boolean }): Promise<Call | null>;
  decline(callId: string): Promise<void>;
  cancel(callId: string): Promise<void>;
  leave(callId: string): Promise<void>;
  rejoin(): void;
  mediaConnected(callId: string): void;
  dismiss(): void;
  refresh(): Promise<void>;
}

const noopAsync = async () => {};

export const idleCallsValue: CallsValue = {
  available: false,
  state: { ...initialCallState, ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null },
  start: async () => null,
  accept: async () => null,
  decline: noopAsync,
  cancel: noopAsync,
  leave: noopAsync,
  rejoin() {},
  mediaConnected() {},
  dismiss() {},
  refresh: noopAsync,
};

export const CallsContext = createContext<CallsValue>(idleCallsValue);

export function useCalls(): CallsValue {
  return useContext(CallsContext);
}

const BUSY: readonly CallPhase[] = ['outgoing', 'incoming', 'connecting', 'live', 'rejoinable'];

/** True while this tab rings, calls or is in a call. The call buttons stay disabled then. */
export function isCallBusy(phase: CallPhase): boolean {
  return BUSY.includes(phase);
}
