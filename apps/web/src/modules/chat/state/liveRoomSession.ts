/**
 * A counter per conversation that moves each time the room opens. Live markers are keyed by it,
 * so the set from a previous visit is never read again, even on the first render after a switch.
 */
const sessionByConversation = new Map<string, number>();
let lastSession = 0;

export function startLiveRoomSession(conversationId: string): void {
  lastSession += 1;
  sessionByConversation.set(conversationId, lastSession);
}

export function liveRoomSession(conversationId: string): number {
  return sessionByConversation.get(conversationId) ?? 0;
}
