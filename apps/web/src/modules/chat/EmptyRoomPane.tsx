import React, { useMemo, useRef, useState } from 'react';
import {
  FileUp,
  Globe,
  MessageSquarePlus,
  Search,
  UserPlus,
} from 'lucide-react';
import type { Conversation } from '../../api/clients/chat';
import { AchillesCharacter } from '../../components/ui/AchillesCharacter';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';

interface EmptyRoomPaneProps {
  conversations: readonly Conversation[];
  usersById: Map<string, UserProfile>;
  isGuest: boolean;
  canAccessContacts: boolean;
  onNewChat: () => void;
  onSendDocument: (conversationId: string, files: File[]) => void;
  onAddContact: () => void;
}

export const EmptyRoomPane: React.FC<EmptyRoomPaneProps> = ({
  conversations,
  usersById,
  isGuest,
  canAccessContacts,
  onNewChat,
  onSendDocument,
  onAddContact,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pickedFiles, setPickedFiles] = useState<File[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState('');

  const handleSendDocumentClick = () => {
    fileInputRef.current?.click();
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    setPickedFiles(files);
    setSearch('');
    setPickerOpen(true);
  };

  const handlePickConversation = (conversationId: string) => {
    const files = pickedFiles;
    setPickerOpen(false);
    setPickedFiles([]);
    onSendDocument(conversationId, files);
  };

  const filteredConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => {
      const label = conversationDisplayName(c).toLowerCase();
      return label.includes(q) || c.description.toLowerCase().includes(q);
    });
  }, [conversations, search]);

  const fileSummary =
    pickedFiles.length === 1
      ? `Choose where to send ${pickedFiles[0].name}`
      : `Choose where to send ${pickedFiles.length} files`;

  const hasConversations = conversations.length > 0;
  const actionCardClass =
    'group w-full flex items-center gap-3.5 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] [@media(hover:hover)_and_(pointer:fine)]:hover:border-primary/35 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

  return (
    <div className="h-full flex items-center justify-center bg-background p-6 md:p-8">
      <div className="w-full max-w-md space-y-6">
        <div className="space-y-2 text-center">
          <AchillesCharacter mood={hasConversations ? 'idle' : 'happy'} className="mx-auto mb-4 w-24" />
          <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
            {hasConversations ? 'Select a conversation' : 'No chats yet'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {!hasConversations
              ? isGuest
                ? 'A conversation shows up here as soon as someone adds you.'
                : 'Start one with a colleague and it will show up here.'
              : isGuest
              ? 'Choose a conversation from the sidebar, or send a document into an existing room.'
              : 'Pick a thread from the sidebar, or jump straight into an action below.'}
          </p>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-label="Choose document files"
          onChange={handleFilesSelected}
          className="hidden"
        />

        <div className="space-y-2.5">
          {!isGuest && (
            <button type="button" onClick={onNewChat} className={actionCardClass}>
              <span className="h-9 w-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <MessageSquarePlus className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">New chat</span>
                <span className="block text-xs text-muted-foreground">
                  Start a direct message with a colleague or external contact
                </span>
              </span>
            </button>
          )}

          {hasConversations && (
          <button type="button" onClick={handleSendDocumentClick} className={actionCardClass}>
            <span className="h-9 w-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <FileUp className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">Send document</span>
              <span className="block text-xs text-muted-foreground">
                Pick one or more files and choose a conversation
              </span>
            </span>
          </button>
          )}

          {!isGuest && canAccessContacts && (
            <button type="button" onClick={onAddContact} className={actionCardClass}>
              <span className="h-9 w-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <UserPlus className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">Add contact</span>
                <span className="block text-xs text-muted-foreground">
                  Open contacts to connect with teammates or partners
                </span>
              </span>
            </button>
          )}
        </div>
      </div>

      <Dialog
        open={pickerOpen}
        onOpenChange={(open) => {
          setPickerOpen(open);
          if (!open) setPickedFiles([]);
        }}
      >
        <DialogContent
          title="Send document"
          description={fileSummary}
          className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
        >
          <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto">
            <div className="relative">
              <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search conversations..."
                className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>

            <div className="max-h-72 overflow-y-auto rounded-md border border-border divide-y divide-border">
              {filteredConversations.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  No conversations available.
                </p>
              ) : (
                filteredConversations.map((c) => {
                  const title = conversationDisplayName(c);
                  const peer =
                    c.kind === 'channel' ? null : buildPeerUserProfile(c, usersById);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => handlePickConversation(c.id)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/70 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {peer ? (
                          <UserAvatar user={peer} size="sm" showPresence />
                        ) : (
                          <GroupAvatar name={title} id={c.id} size="sm" />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground truncate">
                              {title}
                            </span>
                            {c.kind === 'ext_dm' && (
                              <Globe
                                className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0"
                                aria-label="External Contact"
                              />
                            )}
                          </div>
                          {c.description && (
                            <p className="text-xs text-muted-foreground truncate">
                              {c.description}
                            </p>
                          )}
                        </div>
                      </div>
                      <span className="text-xs font-medium text-primary shrink-0">Send →</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
