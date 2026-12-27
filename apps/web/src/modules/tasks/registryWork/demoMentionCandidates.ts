// Demo-mode mention candidate filtering (matching crates/achilles-tasks/src/items/mentions.rs)
// and per-comment mentionId memory (avoids growing AchillesContext.tsx / types/achilles.ts).
import type { MentionPerson } from '../../../components/mentions/mentionAt';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { visibleWorkItems } from '../workShell/useWorkSurface';

const commentMentions = new Map<string, string[]>();
registerStoreReset(() => commentMentions.clear());

export function recordDemoCommentMentions(commentId: string, mentionIds: readonly string[]): void {
  if (mentionIds.length > 0) {
    commentMentions.set(commentId, [...mentionIds]);
  }
}

export function getDemoCommentMentions(commentId: string): readonly string[] {
  return commentMentions.get(commentId) ?? [];
}

/**
 * Active users who can read `item`, excluding `caller`, ordered by `lower(name)` then `id`.
 * Mirrors the server guest rule: a guest caller is only offered the item's assignee, reporter,
 * watchers and existing commenters.
 */
export function demoWorkMentionCandidates(
  item: TaskItem,
  caller: UserProfile,
  users: readonly UserProfile[],
  projects: readonly TaskProject[],
  teams: readonly Team[],
  query: string | null,
): MentionPerson[] {
  if (query === null) return [];
  if (visibleWorkItems(caller, [item], projects, teams).length === 0) return [];
  const trimmed = query.trim().toLowerCase();
  const isGuestCaller = caller.orgRole === 'guest';
  const guestAllowed = isGuestCaller
    ? new Set<string>([
        ...(item.assigneeId ? [item.assigneeId] : []),
        ...(item.reporterId ? [item.reporterId] : []),
        ...(item.watcherIds ?? []),
        ...(item.comments ?? []).map((c) => c.authorId),
      ])
    : null;

  return users
    .filter((user) => {
      if (user.id === caller.id) return false;
      if (guestAllowed && !guestAllowed.has(user.id)) return false;
      if (trimmed && !user.name.toLowerCase().includes(trimmed)) return false;
      return visibleWorkItems(user, [item], projects, teams).length > 0;
    })
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id))
    .map((user) => ({
      id: user.id,
      displayName: user.name,
      isGuest: user.orgRole === 'guest',
    }));
}
