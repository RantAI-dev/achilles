import type { CallSnapshot } from '../../api/clients/calls';
import { callEndedLine } from './callLabels';
import type { CallStoreSnapshot } from './state/callStore';

/** What the overlay shows. Pure, so the mapping from call state is tested without a DOM. */
export type OverlayView =
  | {
      kind: 'incoming';
      call: CallSnapshot;
      title: string;
      who: string;
      silent: boolean;
      /** The group avatar for a group call, else the caller's avatar. */
      avatar: { kind: 'group'; conversationId: string } | { kind: 'user'; userId: string };
    }
  | { kind: 'waiting'; call: CallSnapshot; title: string }
  | { kind: 'outgoing'; call: CallSnapshot; title: string }
  | { kind: 'notice'; text: string }
  | { kind: 'ended'; line: string };

export interface OverlayInput {
  state: CallStoreSnapshot;
  userId: string;
  nameOf: (userId: string) => string;
  groupNameOf: (conversationId: string) => string;
}

/** The other person on a direct call; the initiator when no one else is listed. */
export function peerIdOf(call: CallSnapshot, userId: string): string {
  return call.participants.find((p) => p.userId !== userId)?.userId ?? call.initiatorId;
}

/** What a call is called on screen: the group name, or the other person's name on a direct call. */
export function titleOfCall(
  call: CallSnapshot,
  userId: string,
  nameOf: (userId: string) => string,
  groupNameOf: (conversationId: string) => string
): string {
  return call.scope === 'group' ? groupNameOf(call.conversationId) : nameOf(peerIdOf(call, userId));
}

export function overlayViewOf(input: OverlayInput): OverlayView | null {
  const { state, userId, nameOf, groupNameOf } = input;
  const { phase, call, waiting, notice } = state;
  const titleOf = (c: CallSnapshot) => titleOfCall(c, userId, nameOf, groupNameOf);
  const incomingOf = (c: CallSnapshot, silent: boolean): OverlayView => ({
    kind: 'incoming',
    call: c,
    title: titleOf(c),
    who: nameOf(c.initiatorId),
    silent,
    avatar: c.scope === 'group' ? { kind: 'group', conversationId: c.conversationId } : { kind: 'user', userId: c.initiatorId },
  });

  if (phase === 'incoming' && call) return incomingOf(call, state.silent);
  // A second ring while the user is joined and the dock is not connected here gets the full ring.
  if (phase === 'rejoinable' && waiting) return incomingOf(waiting, false);
  if (waiting) return { kind: 'waiting', call: waiting, title: titleOf(waiting) };
  if (phase === 'outgoing' && call) return { kind: 'outgoing', call, title: titleOf(call) };
  if (phase === 'ended' && call) return { kind: 'ended', line: callEndedLine(call, state.endReason) };
  if (phase === 'idle' && notice === 'answered_elsewhere') {
    return { kind: 'notice', text: 'Answered on another device' };
  }
  return null;
}
