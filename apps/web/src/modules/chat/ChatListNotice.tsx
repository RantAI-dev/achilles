import React from 'react';
import type { AchillesMood } from '../../components/ui/AchillesCharacter';
import type { ChatFilter } from './chatHelpers';
import { ChatNotice } from './ChatNotice';

type ListState = 'loading' | 'error' | 'empty' | 'search' | 'folder' | ChatFilter;

const NOTHING_HERE: Record<'search' | 'folder' | ChatFilter, { mood: AchillesMood; title: string; description?: string }> = {
  search: { mood: 'search', title: 'No chats found', description: 'Try another name or word.' },
  folder: { mood: 'sleep', title: 'This folder is empty', description: 'Edit it to add chats.' },
  unread: { mood: 'sleep', title: "You're all caught up" },
  groups: { mood: 'sleep', title: 'No groups yet' },
  dms: { mood: 'sleep', title: 'No direct messages yet' },
  all: { mood: 'sleep', title: 'No chats yet' },
};

const ROW_WIDTHS = ['w-28', 'w-20', 'w-32', 'w-24', 'w-28', 'w-16', 'w-24', 'w-32'];

/** What the conversation list shows when it has no rows: a skeleton of rows, or one short notice. */
export const ChatListNotice: React.FC<{ state: ListState; onRetry: () => void }> = ({ state, onRetry }) => {
  if (state === 'loading') {
    return (
      <div aria-hidden data-testid="chat-list-skeleton" className="animate-pulse motion-reduce:animate-none">
        {ROW_WIDTHS.map((width, i) => (
          <div key={i} className="flex items-center gap-2.5 p-2 max-md:gap-3">
            <span className="h-9 w-9 max-md:h-[52px] max-md:w-[52px] max-md:rounded-[15px] shrink-0 rounded-[10px] bg-foreground/[0.07]" />
            <span className="min-w-0 flex-1 space-y-2">
              <span className={`block h-3 rounded bg-foreground/[0.07] ${width}`} />
              <span className="block h-2.5 w-full rounded bg-foreground/[0.05]" />
            </span>
          </div>
        ))}
      </div>
    );
  }
  if (state === 'error' || state === 'empty') {
    // From md up the pane beside the list carries the character and the action, so the list stays quiet.
    const title = state === 'error' ? "Couldn't load your chats" : 'No chats yet';
    return (
      <>
        <p className="hidden px-3 py-8 text-center text-sm text-muted-foreground md:block">{title}</p>
        <ChatNotice
          className="px-6 py-16 md:hidden"
          mood={state === 'error' ? 'error' : 'chat'}
          title={title}
          description={
            state === 'error' ? 'Check your connection, then try again.' : 'Start one with a colleague and it will show up here.'
          }
          onRetry={state === 'error' ? onRetry : undefined}
        />
      </>
    );
  }
  return <ChatNotice size="sm" className="px-3 py-10" {...NOTHING_HERE[state]} />;
};
