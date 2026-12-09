import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Globe, MessageSquarePlus, Plus, UsersRound } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { SearchInput } from '../../components/ui/SearchInput';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import {
  buildPeerUserProfile,
  conversationDisplayName,
  formatConversationListTime,
  formatConversationPreview,
  formatUnreadBadge,
  type ChatFilter,
} from './chatHelpers';
import { chatNav, useChatNav } from './state/chatNav';
import { resolveIanaTimeZone } from './state/messageGroups';
import { useConversations } from './state/useChat';

export const ChatSidebarSection: React.FC = () => {
  const { currentUser, users } = useAchilles();
  const { data: conversations = [] } = useConversations();
  const { activeConversationId } = useChatNav();

  const [chatSearch, setChatSearch] = useState('');
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');

  const usersById = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) map.set(u.id, u);
    return map;
  }, [users]);

  const timeZone = useMemo(
    () => resolveIanaTimeZone(currentUser.timezone),
    [currentUser.timezone]
  );

  const filteredConversations = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    return conversations.filter((c) => {
      if (chatFilter === 'unread' && c.unreadCount === 0) return false;
      if (chatFilter === 'groups' && c.kind !== 'channel') return false;
      if (chatFilter === 'dms' && c.kind === 'channel') return false;
      if (q) {
        const label = conversationDisplayName(c).toLowerCase();
        const desc = c.description.toLowerCase();
        return label.includes(q) || desc.includes(q);
      }
      return true;
    });
  }, [conversations, chatFilter, chatSearch]);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <h2 className="sr-only">Messenger</h2>

      <div className="p-3 pb-2.5 border-b border-sidebar-border space-y-2.5 shrink-0">
        <div className="flex items-center gap-2">
          <SearchInput
            size="sm"
            className="flex-1"
            value={chatSearch}
            onChange={setChatSearch}
            placeholder="Search conversations..."
          />
          <Menu.Root>
            <Tooltip content="New Conversation">
              <Menu.Trigger
                aria-label="New Conversation"
                className={buttonVariants({ variant: 'outline', size: 'iconSm' })}
              >
                <Plus className="h-4 w-4" />
              </Menu.Trigger>
            </Tooltip>
            <Menu.Portal>
              <Menu.Positioner sideOffset={6} align="end" className="z-50">
                <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                  {currentUser.orgRole !== 'guest' && (
                    <Menu.Item
                      onClick={() => chatNav.openGroupDialog([])}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <UsersRound className="h-4 w-4 text-primary" />
                      <span>New Group Chat</span>
                    </Menu.Item>
                  )}
                  <Menu.Item
                    onClick={() => chatNav.openDmDialog()}
                    className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                  >
                    <MessageSquarePlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    <span>New Direct Message</span>
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>

        <SegmentedControl<ChatFilter>
          size="sm"
          fullWidth
          value={chatFilter}
          onValueChange={setChatFilter}
          ariaLabel="Filter conversations"
          options={[
            { value: 'all', label: 'All' },
            { value: 'unread', label: 'Unread' },
            { value: 'groups', label: 'Groups' },
            { value: 'dms', label: 'DMs' },
          ]}
        />
      </div>

      <div className="flex-1 overflow-y-auto scroll-fade-y px-2 pb-2 space-y-0.5">
        {filteredConversations.length === 0 ? (
          <div className="py-8 px-3 text-center text-sm text-muted-foreground">
            No conversations match this filter.
          </div>
        ) : (
          filteredConversations.map((c) => {
            const active = activeConversationId === c.id;
            const title = conversationDisplayName(c);
            const peerProfile =
              c.kind === 'channel' ? null : buildPeerUserProfile(c, usersById);
            const preview = formatConversationPreview(c, currentUser.id);
            const timeLabel = formatConversationListTime(
              c.lastMessage?.createdAt ?? c.lastMessageAt,
              timeZone
            );

            return (
              <button
                key={c.id}
                type="button"
                onClick={() => chatNav.setActiveConversationId(c.id)}
                className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  active
                    ? 'bg-brand-soft text-foreground'
                    : '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-sidebar-accent text-foreground'
                }`}
              >
                {peerProfile ? (
                  <UserAvatar user={peerProfile} size="sm" showPresence />
                ) : (
                  <GroupAvatar name={title} id={c.id} size="sm" active={active} />
                )}

                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className={`text-sm truncate flex items-center gap-1 ${
                        active || c.unreadCount > 0
                          ? 'font-semibold text-foreground'
                          : 'font-medium text-foreground'
                      }`}
                    >
                      <span className="truncate">{title}</span>
                      {c.kind === 'ext_dm' && (
                        <Globe
                          className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0"
                          aria-label="External Contact"
                        />
                      )}
                      {c.archivedAt && (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                          Archived
                        </span>
                      )}
                    </span>
                    {timeLabel && (
                      <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                        {timeLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-1.5 mt-0.5">
                    <p className="text-xs text-muted-foreground truncate">{preview}</p>
                    {c.unreadCount > 0 && (
                      <span className="shrink-0 min-w-4 h-4 px-1 rounded-full bg-brand-soft text-[11px] font-semibold text-brand-text tabular-nums inline-flex items-center justify-center">
                        {formatUnreadBadge(c.unreadCount)}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
