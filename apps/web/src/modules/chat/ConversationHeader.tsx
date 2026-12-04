import React from 'react';
import { Globe, ShieldCheck, UserPlus, Users } from 'lucide-react';
import type { Conversation } from '../../api/clients/chat';
import { Button } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { CHAT_FEATURES } from './chatFeatures';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';

interface ConversationHeaderProps {
  conversation: Conversation;
  memberCount: number;
  isGuest: boolean;
  usersById: Map<string, UserProfile>;
  onOpenAddMembers: () => void;
}

export const ConversationHeader: React.FC<ConversationHeaderProps> = ({
  conversation,
  memberCount,
  isGuest,
  usersById,
  onOpenAddMembers,
}) => {
  const title = conversationDisplayName(conversation);
  const peerProfile =
    conversation.kind === 'channel' ? null : buildPeerUserProfile(conversation, usersById);

  return (
    <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
      <div className="flex items-center gap-2.5 min-w-0">
        {conversation.kind === 'channel' ? (
          <GroupAvatar name={title} id={conversation.id} size="sm" />
        ) : (
          peerProfile && <UserAvatar user={peerProfile} size="sm" showPresence />
        )}
        <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
          {title}
        </h1>
        {conversation.kind === 'ext_dm' ? (
          <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <Globe className="h-3.5 w-3.5" />
            External Contact
          </span>
        ) : conversation.hasExternalGuests ? (
          <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <Globe className="h-3.5 w-3.5" />
            External Guest
          </span>
        ) : (
          <span className="hidden md:inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
            <ShieldCheck className="h-3.5 w-3.5 text-primary" />
            Internal Only
          </span>
        )}
        {conversation.description && (
          <span className="hidden xl:inline text-xs text-muted-foreground truncate">
            · {conversation.description}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {CHAT_FEATURES.pinnedAssets && null}
        {CHAT_FEATURES.summarizeThread && null}
        {CHAT_FEATURES.agentsInChat && null}
        {conversation.kind === 'channel' && !isGuest ? (
          <Tooltip content="Add members to this group">
            <Button
              variant="outline"
              size="sm"
              aria-label="Add members"
              onClick={onOpenAddMembers}
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span className="tabular-nums">{memberCount}</span>
            </Button>
          </Tooltip>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 h-8 text-xs text-muted-foreground tabular-nums">
            <Users className="h-3.5 w-3.5" />
            {memberCount}
          </span>
        )}
      </div>
    </header>
  );
};
