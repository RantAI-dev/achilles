import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Globe, MessageSquarePlus, SquarePen, UsersRound } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { SearchInput } from '../../components/ui/SearchInput';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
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
import { CHAT_SEARCH_ID, setChatSearchOpen, useChatSearchOpen } from './state/chatSearchState';
import { chatNav, useChatNav } from './state/chatNav';
import { resolveIanaTimeZone } from './state/messageGroups';
import { useConversations } from './state/useChat';
import { VoicePreview } from './VoicePreview';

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

  // On a phone the Search button at the top opens the field, and closing it ends the search.
  const isPhone = useIsPhone();
  const searchOpen = useChatSearchOpen();
  useEffect(() => () => setChatSearchOpen(false), []);
  // Back closes the search first, as it closes the sheets, rather than leaving Chat.
  usePhoneBack(isPhone && searchOpen, () => setChatSearchOpen(false));
  useEffect(() => {
    if (isPhone && !searchOpen) setChatSearch('');
  }, [isPhone, searchOpen]);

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
    <div className="relative flex flex-col h-full overflow-hidden">
      <h2 className="sr-only">Messenger</h2>

      <div ref={filtersRef} className="shrink-0 space-y-2 p-2">
        {isPhone ? (
          searchOpen && (
            <div id={CHAT_SEARCH_ID} className="flex items-center gap-2 px-1">
              <SearchInput
                autoFocus
                className="min-w-0 flex-1"
                inputClassName="h-12 rounded-full border-transparent bg-muted pl-11 text-base focus:border-transparent focus:ring-0"
                value={chatSearch}
                onChange={setChatSearch}
                placeholder="Search chats"
              />
              <button
                type="button"
                onClick={() => setChatSearchOpen(false)}
                className="h-11 shrink-0 cursor-pointer rounded-md px-1 text-[15px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </button>
            </div>
          )
        ) : (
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
        )}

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

      <div className="flex-1 overflow-y-auto scroll-fade-y px-2 pb-2 max-md:pb-14">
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
                className={`w-full flex items-center gap-2.5 rounded-[10px] p-2 max-md:gap-3 max-md:rounded-[16px] text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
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
                    className="[&>span]:ring-sidebar max-md:[&>span]:ring-background max-md:[&>div:first-child]:h-[52px] max-md:[&>div:first-child]:w-[52px] max-md:[&>div:first-child]:text-[17px]"
                  />
                ) : (
                  <GroupAvatar name={title} id={c.id} size="md" className="max-md:[&>div]:h-[52px] max-md:[&>div]:w-[52px] max-md:[&>div]:rounded-[15px] max-md:[&>div]:text-[17px]" />
                )}

                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className="text-sm max-md:text-[16.5px] max-md:leading-6 text-foreground truncate flex items-center gap-1"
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
                        className="shrink-0 text-xs max-md:text-[13px] tabular-nums text-muted-foreground"
                      >
                        {timeLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <p
                      className="truncate text-[13px] leading-5 max-md:text-[15px] max-md:leading-[22px] text-muted-foreground"
                    >
                      <VoicePreview text={preview} />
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
      {isPhone && !searchOpen && (
        <button
          type="button"
          onClick={() => chatNav.openDmDialog()}
          className="absolute right-4 bottom-[calc(var(--phone-tab-clear,18px)-2px)] z-10 inline-flex h-11 cursor-pointer items-center gap-2 rounded-full bg-primary pl-4 pr-5 text-[15px] font-medium text-primary-foreground shadow-(--fab-shadow) outline-none transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <SquarePen aria-hidden="true" className="h-[18px] w-[18px]" />
          New chat
        </button>
      )}
    </div>
  );
};
