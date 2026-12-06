import { registerStoreReset } from '../../../store/resetRegistry';
import type { PendingMessage } from './messageLog';

/**
 * Client keys of pending sends whose enter animation already played, per conversation.
 * A pending bubble that remounts (switching rooms and back) must not animate again.
 * Kept outside the query cache: it is per-viewer view state, never shared or read back.
 */
const enteredByConversation = new Map<string, Set<string>>();
/** When each pending bubble first appeared, by `<conversationId>:<key>`. */
const startedAt = new Map<string, number>();
/** Enter animations a sent bubble continues from its pending bubble, by message id. */
const handedOff = new Map<string, number>();
/** The message each pending send was handed to, by `<conversationId>:<key>`. */
const handedOffKeys = new Map<string, string>();

/** Length of the bubble enter animation (MessageBubble's `animation-duration`). */
export const BUBBLE_ENTER_MS = 180;

/** Forgets every enter and handoff marker; resetAllStores also runs this on persona switch, demo reset, logout and a 401, so one viewer's marks cannot replay in the next. */
export function resetPendingEnter(): void {
  enteredByConversation.clear();
  startedAt.clear();
  handedOff.clear();
  handedOffKeys.clear();
}

registerStoreReset(resetPendingEnter);

export function hasPendingEntered(conversationId: string, key: string): boolean {
  return enteredByConversation.get(conversationId)?.has(key) ?? false;
}

export function markPendingEntered(conversationId: string, key: string): void {
  const entered = enteredByConversation.get(conversationId) ?? new Set<string>();
  entered.add(key);
  enteredByConversation.set(conversationId, entered);
  const startKey = `${conversationId}:${key}`;
  if (!startedAt.has(startKey)) startedAt.set(startKey, performance.now());
}

/**
 * Called when a send settles into a real message. The sent bubble replaces the pending one, so it
 * carries on the pending bubble's enter animation instead of cutting it short. A pending bubble that
 * never painted (a send that settled at once) hands off a full animation.
 */
export function handOffPendingEnter(conversationId: string, key: string, messageId: string): void {
  const now = performance.now();
  const startKey = `${conversationId}:${key}`;
  // The own socket frame may hand off first; the send response must not restart the animation.
  if (handedOff.has(messageId)) return;
  handedOff.set(messageId, startedAt.get(startKey) ?? now);
  startedAt.delete(startKey);
  handedOffKeys.set(startKey, messageId);
  for (const [id, at] of handedOff) {
    if (now - at > BUBBLE_ENTER_MS) handedOff.delete(id);
  }
  for (const [k, id] of handedOffKeys) {
    if (!handedOff.has(id)) handedOffKeys.delete(k);
  }
}

/** Milliseconds of the enter animation a sent bubble should skip, or null when it should not animate. */
export function pendingEnterElapsed(messageId: string): number | null {
  const at = handedOff.get(messageId);
  if (at === undefined) return null;
  const elapsed = performance.now() - at;
  return elapsed < BUBBLE_ENTER_MS ? elapsed : null;
}

/** Forgets the keys that left the pending list (the send settled or was dropped). */
export function forgetSettledPending(conversationId: string, pendingKeys: readonly string[]): void {
  const live = new Set(pendingKeys);
  const prefix = `${conversationId}:`;
  // A failed or dropped send never hands off, so its start time is dropped here.
  for (const map of [startedAt, handedOffKeys]) {
    for (const startKey of map.keys()) {
      if (startKey.startsWith(prefix) && !live.has(startKey.slice(prefix.length))) map.delete(startKey);
    }
  }
  const entered = enteredByConversation.get(conversationId);
  if (!entered) return;
  for (const key of entered) {
    if (!live.has(key)) entered.delete(key);
  }
}

/**
 * The socket frame of an own send can land before the send response, so the sent bubble mounts
 * while its pending bubble is still listed. A message carries no client key, so the pending send
 * with the same body and attachment count is taken as its source.
 */
export function handOffMatchingPending(
  conversationId: string,
  pending: readonly PendingMessage[],
  message: { id: string; body: string; attachments?: readonly unknown[] }
): void {
  const attachmentCount = message.attachments?.length ?? 0;
  // Oldest first, skipping sends already matched, so two identical sends each get their own source.
  const source = pending.find(
    (p) =>
      p.status === 'sending' &&
      p.body === message.body &&
      p.attachmentIds.length === attachmentCount &&
      !handedOffKeys.has(`${conversationId}:${p.key}`)
  );
  if (source) handOffPendingEnter(conversationId, source.key, message.id);
}
