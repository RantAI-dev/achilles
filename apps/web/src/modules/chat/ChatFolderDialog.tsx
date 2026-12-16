import React, { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { toast } from 'sonner';
import type { Conversation } from '../../api/clients/chat';
import { Button } from '../../components/ui/button';
import type { DialogContentProps } from '../../components/ui/dialog';
import { SheetDialog, SheetDialogContent } from '../../components/ui/sheet-dialog';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { SearchInput } from '../../components/ui/SearchInput';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { randomUuid } from '../../lib/randomUuid';
import { PHONE_AVATAR } from './phoneRoom';
import type { UserProfile } from '../../types/achilles';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';
import { FOLDER_NAME_MAX, removeFolder, saveFolder, type ChatFolder } from './state/chatFolders';

interface ChatFolderDialogProps {
  open: boolean;
  /** The folder to edit; null makes a new one. */
  folder: ChatFolder | null;
  userId: string;
  conversations: readonly Conversation[];
  usersById: Map<string, UserProfile>;
  onSaved: (folderId: string) => void;
  onDeleted?: () => void;
  /** Where focus lands on close: the saved folder's chip, or the line's end after a delete. */
  finalFocus?: DialogContentProps['finalFocus'];
  onOpenChange: (open: boolean) => void;
}

/** Names a folder and picks the conversations in it. */
export const ChatFolderDialog: React.FC<ChatFolderDialogProps> = ({
  open,
  folder,
  userId,
  conversations,
  usersById,
  onSaved,
  onDeleted,
  finalFocus,
  onOpenChange,
}) => {
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!open) return;
    setName(folder?.name ?? '');
    setSearch('');
    setPicked(new Set(folder?.conversationIds ?? []));
  }, [open, folder]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? conversations.filter((c) => conversationDisplayName(c).toLowerCase().includes(q)) : conversations;
  }, [conversations, search]);

  const toggle = (id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  // A conversation the user has since left has no row to untick, so it drops out on save.
  const pickedIds = conversations.filter((c) => picked.has(c.id)).map((c) => c.id);
  const canSave = name.trim() !== '' && pickedIds.length > 0;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    const id = folder?.id ?? randomUuid();
    saveFolder(userId, { id, name: name.trim(), conversationIds: pickedIds });
    onSaved(id);
    onOpenChange(false);
  };

  const handleDelete = () => {
    if (!folder) return;
    const at = removeFolder(userId, folder.id);
    onDeleted?.();
    onOpenChange(false);
    toast.success(`Folder "${folder.name}" deleted`, {
      action: { label: 'Undo', onClick: () => saveFolder(userId, folder, at) },
    });
  };

  return (
    <SheetDialog open={open} onOpenChange={onOpenChange}>
      <SheetDialogContent
        action={{ label: folder ? 'Save' : 'Create', disabled: !canSave, form: 'chat-folder-form' }}
        title={folder ? 'Edit folder' : 'New folder'}
        description="Only you see your folders."
        className="flex h-[min(82dvh,600px)] max-w-md flex-col overflow-hidden p-0"
        finalFocus={finalFocus}
      >
        <form id="chat-folder-form" onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 space-y-4 px-5 pb-2 pt-4 max-md:px-4 max-md:pt-2">
            <div>
              <label htmlFor="chat-folder-name" className="mb-1.5 block text-[13px] font-medium text-foreground">
                Name
              </label>
              <div className="relative">
                <input
                  id="chat-folder-name"
                  type="text"
                  value={name}
                  maxLength={FOLDER_NAME_MAX}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Launch"
                  autoComplete="off"
                  aria-describedby="chat-folder-name-count"
                  className="h-9 w-full rounded-lg border border-input bg-background pl-3 pr-14 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base"
                />
                {/* A fixed slot with tabular figures, so the count does not shift as it changes. */}
                <span
                  id="chat-folder-name-count"
                  aria-label={`${name.length} of ${FOLDER_NAME_MAX} characters`}
                  className={cn(
                    'pointer-events-none absolute inset-y-0 right-3 flex w-10 items-center justify-end text-xs tabular-nums transition-colors duration-150',
                    name.length >= FOLDER_NAME_MAX ? 'text-foreground' : 'text-muted-foreground'
                  )}
                >
                  {name.length}/{FOLDER_NAME_MAX}
                </span>
              </div>
            </div>
            <div>
              <p className="mb-1.5 text-[13px] font-medium text-foreground tabular-nums">
                Conversations
                {pickedIds.length > 0 && <span className="text-muted-foreground"> · {pickedIds.length} selected</span>}
              </p>
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder="Search conversations"
                inputClassName="max-md:h-[46px] max-md:rounded-[14px] max-md:border-transparent max-md:bg-muted max-md:text-base"
                // Enter here searches; saving the folder mid-search would close the dialog.
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
              />
            </div>
          </div>

          <div role="group" aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto scroll-fade-y px-3 pb-2">
            {shown.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground">No conversations found.</p>
            )}
            {shown.map((c) => {
              const title = conversationDisplayName(c);
              const peer = c.kind === 'channel' ? null : buildPeerUserProfile(c, usersById);
              const on = picked.has(c.id);
              return (
                <button
                  key={c.id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => toggle(c.id)}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition-colors duration-150 max-md:min-h-[58px] max-md:gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/60"
                >
                  {peer ? <UserAvatar user={peer} size="sm" className={PHONE_AVATAR} /> : <GroupAvatar name={title} id={c.id} size="sm" className="max-md:[&>div]:h-11 max-md:[&>div]:w-11 max-md:[&>div]:rounded-[13px] max-md:[&>div]:text-sm" />}
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground max-md:text-base">{title}</span>
                  <span
                    className={cn(
                      'flex h-[18px] w-[18px] max-md:h-6 max-md:w-6 shrink-0 items-center justify-center rounded-full border transition-colors duration-150',
                      on ? 'border-primary bg-primary text-primary-foreground' : 'border-input'
                    )}
                  >
                    {on && <Check className="h-3 w-3" strokeWidth={3} />}
                  </span>
                </button>
              );
            })}
          </div>

          <div className={cn('flex shrink-0 items-center gap-2 border-t border-border px-5 py-3 max-md:border-t-0 max-md:py-1', !folder && 'max-md:hidden')}>
            {folder && (
              <Button type="button" variant="ghost" size="sm" onClick={handleDelete} className="-ml-2 text-destructive hover:text-destructive max-md:mx-auto max-md:h-11 max-md:text-base">
                Delete folder
              </Button>
            )}
            <Button type="submit" size="sm" disabled={!canSave} className="ml-auto max-md:hidden">
              {folder ? 'Save' : 'Create folder'}
            </Button>
          </div>
        </form>
      </SheetDialogContent>
    </SheetDialog>
  );
};
