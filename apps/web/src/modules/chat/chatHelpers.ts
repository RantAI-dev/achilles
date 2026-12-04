import type { Conversation, Member } from '../../api/clients/chat';
import type { UserProfile } from '../../types/achilles';

export type ChatFilter = 'all' | 'unread' | 'groups' | 'dms';

export function conversationDisplayName(c: Conversation): string {
  if (c.kind === 'channel') return c.name ?? 'Untitled Channel';
  return c.peer?.displayName ?? c.name ?? 'Direct Message';
}

export function formatMessageTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function initialsForName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${Array.from(parts[0])[0] ?? ''}${Array.from(parts[1])[0] ?? ''}`.toUpperCase();
  }
  if (parts.length === 1) {
    return (Array.from(parts[0])[0] ?? '?').toUpperCase();
  }
  return '?';
}

export function syntheticUserProfile(
  id: string,
  displayName: string,
  roleLabel = ''
): UserProfile {
  return {
    id,
    name: displayName,
    initials: initialsForName(displayName),
    role: roleLabel,
    departmentId: '',
    departmentName: '',
    email: '',
    orgRole: 'member',
    workingHours: '',
    timezone: 'UTC',
    status: 'available',
    avatarColor: '#64748B',
  };
}

export function buildMemberDisplayProfile(
  userId: string,
  member: Member | undefined,
  orgUsersById: Map<string, UserProfile>
): { displayName: string; profile: UserProfile } {
  const orgUser = orgUsersById.get(userId);
  const displayName = member?.displayName ?? orgUser?.name ?? 'Unknown User';
  if (orgUser) {
    return {
      displayName,
      profile: orgUser.name === displayName ? orgUser : { ...orgUser, name: displayName },
    };
  }
  const roleLabel = member?.isExternal
    ? 'External Contact'
    : member?.isGuest
      ? 'External Guest'
      : '';
  return {
    displayName,
    profile: syntheticUserProfile(userId, displayName, roleLabel),
  };
}

export function buildPeerUserProfile(
  conv: Conversation,
  orgUsersById: Map<string, UserProfile>
): UserProfile {
  const peerId = conv.peer?.userId ?? '';
  const orgUser = peerId ? orgUsersById.get(peerId) : undefined;
  if (orgUser) return orgUser;
  const label = conv.kind === 'ext_dm' ? 'External Contact' : '';
  return syntheticUserProfile(peerId || conv.id, conversationDisplayName(conv), label);
}
