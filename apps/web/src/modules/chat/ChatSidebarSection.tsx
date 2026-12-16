import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Globe, MessageSquarePlus, Pencil, Plus, SquarePen, UsersRound } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { SearchInput } from '../../components/ui/SearchInput';
import { cn } from '../../lib/cn';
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
import { ChatFolderDialog } from './ChatFolderDialog';
import { useChatFolders, type ChatFolder } from './state/chatFolders';
import { chatNav, useChatNav } from './state/chatNav';
import { resolveIanaTimeZone } from './state/messageGroups';
import { useConversations } from './state/useChat';

const FILTERS: ReadonlyArray<{ value: ChatFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'groups', label: 'Groups' },
  { value: 'dms', label: 'DMs' },
];

const CHIP_CLASS =
  'h-7 cursor-pointer rounded-lg px-2 text-[13px] font-medium transition-colors duration-150 max-md:h-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';
const CHIP_ON = 'bg-muted text-foreground';
const CHIP_OFF = 'text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground';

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

      <div className="shrink-0 space-y-2 p-2">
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

        <div role="group" aria-label="Filter conversations" className="flex flex-wrap gap-x-px gap-y-0.5 max-md:gap-x-0.5">
          {FILTERS.map((f) => {
            const on = !activeFolder && chatFilter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  setFolderId(null);
                  setChatFilter(f.value);
                }}
                className={cn(CHIP_CLASS, on ? CHIP_ON : CHIP_OFF)}
              >
                {f.label}
              </button>
            );
          })}
          {folders.map((folder) => {
            const on = activeFolder?.id === folder.id;
            return (
              <span key={folder.id} className={cn('inline-flex min-w-0 rounded-lg transition-colors duration-150', on && 'bg-muted')}>
                <button
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    setChatFilter('all');
                    setFolderId(folder.id);
                  }}
                  className={cn(CHIP_CLASS, 'min-w-0 truncate', on ? 'pr-1 text-foreground max-md:pr-1' : CHIP_OFF)}
                >
                  {folder.name}
                </button>
                {on && (
                  <button
                    type="button"
                    aria-label={`Edit folder ${folder.name}`}
                    title="Edit folder"
                    onClick={() => setFolderDialog({ open: true, folder })}
                    className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:w-8"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                )}
              </span>
            );
          })}
          <Tooltip content="New folder">
            <button
              type="button"
              aria-label="New folder"
              onClick={() => setFolderDialog({ open: true, folder: null })}
              className={cn(CHIP_CLASS, CHIP_OFF, 'inline-flex w-7 items-center justify-center px-0 max-md:w-10 max-md:px-0')}
            >
              <Plus className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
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
