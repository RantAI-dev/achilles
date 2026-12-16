import React, { useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Globe, MessageSquarePlus, SquarePen, UsersRound } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { SearchInput } from '../../components/ui/SearchInput';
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
import { ChatListNotice } from './ChatListNotice';
import { ChatFilterRow, chipFocusTarget } from './ChatFilterRow';
import { ChatFolderDialog } from './ChatFolderDialog';
import { useChatFolders, type ChatFolder } from './state/chatFolders';
import { chatNav, useChatNav } from './state/chatNav';
import { resolveIanaTimeZone } from './state/messageGroups';
import { useConversations } from './state/useChat';

export const ChatSidebarSection: React.FC = () => {
  const { currentUser, users } = useAchilles();
  const conversationsQuery = useConversations();
  const { data: conversations = [] } = conversationsQuery;
  const { activeConversationId } = useChatNav();

  const [chatSearch, setChatSearch] = useState('');
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');
  const folders = useChatFolders(currentUser.id);
  const [folderId, setFolderId] = useState<string | null>(null);
  // A folder deleted here or in another tab falls back to the plain filter.
  const activeFolder = folders.find((f) => f.id === folderId) ?? null;
  const filtersRef = useRef<HTMLDivElement>(null);
  // Set when a dialog saves or deletes, read once when it closes; null keeps Base UI's default.
  const focusAfterFolder = useRef<string | null>(null);
  const [folderDialog, setFolderDialog] = useState<{ open: boolean; folder: ChatFolder | null }>({
    open: false,
    folder: null,
  });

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
      if (activeFolder && !activeFolder.conversationIds.includes(c.id)) return false;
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
  }, [conversations, chatFilter, chatSearch, activeFolder]);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <h2 className="sr-only">Messenger</h2>

      <div ref={filtersRef} className="shrink-0 space-y-2 p-2">
        <div className="flex items-center gap-1">
          <SearchInput
            size="sm"
            className="flex-1"
            inputClassName="border-transparent bg-muted text-[13px]"
            value={chatSearch}
            onChange={setChatSearch}
            placeholder="Search conversations"
          />
          <Menu.Root>
            <Tooltip content="New Conversation">
              <Menu.Trigger
                aria-label="New Conversation"
                className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
              >
                <SquarePen className="h-4 w-4" />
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

        <ChatFilterRow
          filter={chatFilter}
          folders={folders}
          activeFolder={activeFolder}
          onFilter={(value) => {
            setFolderId(null);
            setChatFilter(value);
          }}
          onFolder={(id) => {
            setChatFilter('all');
            setFolderId(id);
          }}
          onEditFolder={(folder) => setFolderDialog({ open: true, folder })}
          onNewFolder={() => setFolderDialog({ open: true, folder: null })}
        />
      </div>

      <ChatFolderDialog
        open={folderDialog.open}
        folder={folderDialog.folder}
        userId={currentUser.id}
        conversations={conversations}
        usersById={usersById}
        onSaved={(id) => {
          // A saved folder opens with every one of its chats, not only the ones the filter left.
          setChatFilter('all');
          setFolderId(id);
          focusAfterFolder.current = `folder:${id}`;
        }}
        onDeleted={() => {
          focusAfterFolder.current = 'end';
        }}
        finalFocus={() => {
          const key = focusAfterFolder.current;
          focusAfterFolder.current = null;
          // The deleted folder's pencil, or a menu item, opened the dialog and is gone.
          return key ? (chipFocusTarget(filtersRef.current, key) ?? true) : true;
        }}
        onOpenChange={(open) => setFolderDialog((prev) => ({ ...prev, open }))}
      />

      <div className="flex-1 overflow-y-auto scroll-fade-y px-2 pb-2">
        {filteredConversations.length === 0 ? (
          <ChatListNotice
            state={
              conversationsQuery.isLoading
                ? 'loading'
                : conversationsQuery.isError && !conversationsQuery.data
                  ? 'error'
                  : conversations.length === 0
                    ? 'empty'
                    : chatSearch.trim()
                      ? 'search'
                      : activeFolder
                        ? 'folder'
                        : chatFilter
            }
            onRetry={() => void conversationsQuery.refetch()}
          />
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
                className={`w-full flex items-center gap-2.5 rounded-[10px] p-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  active
                    ? 'bg-muted text-foreground'
                    : '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/60 text-foreground'
                }`}
              >
                {peerProfile ? (
                  <UserAvatar
                    user={peerProfile}
                    size="md"
                    showPresence
                    className="[&>span]:ring-sidebar"
                  />
                ) : (
                  <GroupAvatar name={title} id={c.id} size="md" />
                )}

                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className="text-sm text-foreground truncate flex items-center gap-1"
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
                      <span
                        className="shrink-0 text-xs tabular-nums text-muted-foreground"
                      >
                        {timeLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <p
                      className="truncate text-[13px] leading-5 text-muted-foreground"
                    >
                      {preview}
                    </p>
                    {c.unreadCount > 0 && (
                      <span className="shrink-0 min-w-[18px] h-[18px] px-[5px] rounded-full bg-badge text-[11px] font-semibold text-badge-foreground tabular-nums inline-flex items-center justify-center">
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
