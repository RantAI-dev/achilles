import React from 'react';
import { Globe, Users, UsersRound } from 'lucide-react';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { syntheticUserProfile } from './chatHelpers';
import type { MentionGroup } from './mentionGroups';
import type { MentionCandidate } from './mentionBuzzTypes';

export type MentionPickerItem =
  | { kind: 'all'; id: '__all__'; displayName: 'all' }
  | { kind: 'user'; id: string; userId: string; displayName: string; isExternal?: boolean }
  | { kind: 'group'; id: string; groupId: string; displayName: string; memberCount: number };

export interface MentionPickerProps {
  open: boolean;
  query: string;
  candidates: readonly MentionCandidate[];
  /** User groups, listed after the members (W2-12). */
  groups?: readonly MentionGroup[];
  canMentionAll?: boolean;
  activeIndex: number;
  listboxId?: string;
  onActiveIndexChange?: (index: number) => void;
  onSelect: (item: MentionPickerItem) => void;
}

/** Filters mention candidates (plus `@all` when allowed, then matching groups) for the current `@query`. */
export function filterMentionItems(
  candidates: readonly MentionCandidate[],
  query: string,
  canMentionAll = true,
  groups: readonly MentionGroup[] = []
): MentionPickerItem[] {
  const q = query.trim().toLowerCase();
  const items: MentionPickerItem[] = [];

  if (canMentionAll && (q.length === 0 || 'all'.includes(q))) {
    items.push({ kind: 'all', id: '__all__', displayName: 'all' });
  }

  for (const c of candidates) {
    if (q.length === 0 || c.displayName.toLowerCase().includes(q)) {
      items.push({
        kind: 'user',
        id: c.userId,
        userId: c.userId,
        displayName: c.displayName,
        isExternal: c.isExternal,
      });
    }
  }

  for (const g of groups) {
    if (q.length === 0 || g.handle.toLowerCase().includes(q)) {
      items.push({
        kind: 'group',
        id: `group:${g.groupId}`,
        groupId: g.groupId,
        displayName: g.handle,
        memberCount: g.memberCount,
      });
    }
  }

  return items;
}

/**
 * Keyboard-driven mention popover anchored above the composer input.
 * Opens instantaneously (no animation) because `@` mentions trigger repeatedly during typing.
 */
export const MentionPicker: React.FC<MentionPickerProps> = ({
  open,
  query,
  candidates,
  groups = [],
  canMentionAll = true,
  activeIndex,
  listboxId = 'chat-mention-picker',
  onActiveIndexChange,
  onSelect,
}) => {
  if (!open) return null;

  const items = filterMentionItems(candidates, query, canMentionAll, groups);
  const clampedIndex = items.length > 0 ? Math.max(0, Math.min(activeIndex, items.length - 1)) : -1;

  return (
    <div
      id={listboxId}
      role="listbox"
      aria-label="Mention suggestions"
      data-chat-popover="mention-picker"
      className="absolute bottom-full left-0 mb-1.5 z-50 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
    >
      {items.length === 0 ? (
        <div className="px-2.5 py-2 text-xs text-muted-foreground">No matching members</div>
      ) : (
        <div className="max-h-56 overflow-y-auto space-y-0.5">
          {items.map((item, idx) => {
            const selected = idx === clampedIndex;
            const optionId = `${listboxId}-opt-${idx}`;
            return (
              <button
                key={item.id}
                id={optionId}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => onActiveIndexChange?.(idx)}
                onClick={() => onSelect(item)}
                className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm cursor-pointer transition-colors duration-100 ${
                  selected
                    ? 'bg-accent text-accent-foreground'
                    : 'text-popover-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/60'
                }`}
              >
                {item.kind === 'group' ? (
                  <>
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        data-mention-group-icon
                        className="h-6 w-6 rounded-full bg-primary/12 text-primary flex items-center justify-center shrink-0"
                      >
                        <UsersRound className="h-3.5 w-3.5" />
                      </span>
                      <span className="text-xs font-medium text-foreground truncate">
                        {item.displayName}
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                      {item.memberCount} {item.memberCount === 1 ? 'member' : 'members'}
                    </span>
                  </>
                ) : item.kind === 'all' ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="h-6 w-6 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                      <Users className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-foreground">@all</div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        Notify everyone in this conversation
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center gap-2 min-w-0">
                      <UserAvatar
                        user={syntheticUserProfile(item.userId, item.displayName)}
                        size="xs"
                      />
                      <span className="text-xs font-medium text-foreground truncate">
                        {item.displayName}
                      </span>
                    </div>
                    {item.isExternal && (
                      <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                        <Globe className="h-2.5 w-2.5" />
                        External
                      </span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
