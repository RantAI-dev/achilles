import { registerStoreReset } from '../../../store/resetRegistry';

/**
 * Groups this tab is dissolving. Their `conversation.left` (reason `dissolved`) skips its toast, because the
 * caller already got "Group dissolved" from the mutation; the event can arrive before or after that answer.
 */
const dissolving = new Set<string>();

export function markSelfDissolving(conversationId: string): void {
  dissolving.add(conversationId);
}

export function clearSelfDissolving(conversationId: string): void {
  dissolving.delete(conversationId);
}

/** True once for a group this tab dissolved; the mark is used up. */
export function takeSelfDissolved(conversationId: string): boolean {
  return dissolving.delete(conversationId);
}

/** Clears every dissolve mark; resetAllStores also runs this on persona switch, demo reset, logout and a 401, so a dissolve in one cannot mute the other's toast. */
export function resetSelfDissolved(): void {
  dissolving.clear();
}

registerStoreReset(resetSelfDissolved);
