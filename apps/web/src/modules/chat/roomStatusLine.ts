import type { Conversation, Member } from '../../api/clients/chat';
import { STATUS_LABELS } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';

/**
 * The line under the room's name: the size of a group and how many of its people are available, or
 * the other person's status. Empty when nothing is known yet. Without presence every profile reads
 * as available, so only the size of a group is shown.
 */
export function roomStatusLine(
  conversation: Conversation,
  members: readonly Member[],
  usersById: ReadonlyMap<string, UserProfile>,
  showPresence: boolean
): string {
  if (conversation.kind === 'ext_dm') return 'External Contact';
  if (conversation.kind !== 'channel') {
    const peer = conversation.peer ? usersById.get(conversation.peer.userId) : undefined;
    return peer && showPresence ? STATUS_LABELS[peer.status] : '';
  }
  if (members.length === 0) return '';
  const size = `${members.length} ${members.length === 1 ? 'member' : 'members'}`;
  if (!showPresence) return size;
  const available = members.filter((m) => usersById.get(m.userId)?.status === 'available').length;
  return available > 0 ? `${size} · ${available} available` : size;
}
