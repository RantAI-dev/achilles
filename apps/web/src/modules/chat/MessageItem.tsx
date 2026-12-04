import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Download, Loader2, Paperclip, RotateCcw } from 'lucide-react';
import type { Attachment, Member, Message } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { CHAT_FEATURES } from './chatFeatures';
import { buildMemberDisplayProfile, formatFileSize, formatMessageTime } from './chatHelpers';
import type { PendingMessage } from './state/messageLog';
import { useAttachmentDownload } from './state/useChat';

interface AttachmentChipProps {
  conversationId: string;
  attachment: Attachment;
}

const MessageAttachmentChip: React.FC<AttachmentChipProps> = ({ conversationId, attachment }) => {
  const [requested, setRequested] = useState(false);
  const triggerNextRef = useRef(false);
  const downloadQuery = useAttachmentDownload(conversationId, attachment.blobId, {
    enabled: requested,
  });

  useEffect(() => {
    if (!triggerNextRef.current || !downloadQuery.data) return;
    triggerNextRef.current = false;
    const anchor = document.createElement('a');
    anchor.href = downloadQuery.data;
    anchor.download = attachment.filename;
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, [downloadQuery.data, attachment.filename]);

  const handleClick = () => {
    triggerNextRef.current = true;
    if (requested && downloadQuery.isError) {
      void downloadQuery.refetch();
      return;
    }
    if (requested && downloadQuery.data) {
      triggerNextRef.current = false;
      const anchor = document.createElement('a');
      anchor.href = downloadQuery.data;
      anchor.download = attachment.filename;
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      return;
    }
    setRequested(true);
  };

  return (
    <div className="inline-flex flex-col gap-1">
      <button
        type="button"
        onClick={handleClick}
        className="inline-flex items-center gap-2 rounded-md border border-border bg-card hover:bg-accent px-2.5 py-1.5 text-xs text-foreground transition-colors cursor-pointer"
      >
        <Paperclip className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <span className="font-medium truncate max-w-[200px]">{attachment.filename}</span>
        <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
          {formatFileSize(attachment.sizeBytes)}
        </span>
        {downloadQuery.isFetching ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground shrink-0" />
        ) : (
          <Download className="h-3.5 w-3.5 text-primary shrink-0" />
        )}
      </button>
      {downloadQuery.isError && (
        <span role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
          {formatMutationError(downloadQuery.error)}
        </span>
      )}
    </div>
  );
};

interface MessageItemProps {
  conversationId: string;
  message: Message;
  member: Member | undefined;
  usersById: Map<string, UserProfile>;
}

export const MessageItem: React.FC<MessageItemProps> = ({
  conversationId,
  message,
  member,
  usersById,
}) => {
  const { displayName, profile } = buildMemberDisplayProfile(message.senderId, member, usersById);

  return (
    <div className="group relative flex items-start gap-3 rounded-lg p-3 -mx-3 transition-colors duration-150 hover:bg-muted/45">
      <UserAvatar user={profile} size="md" showPresence />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-foreground">{displayName}</span>
            {member?.isExternal ? (
              <span className="text-xs text-muted-foreground">External Contact</span>
            ) : member?.isGuest ? (
              <span className="text-xs text-muted-foreground">External Guest</span>
            ) : profile.role ? (
              <span className="text-xs text-muted-foreground">{profile.role}</span>
            ) : null}
            <span className="text-xs font-mono text-muted-foreground tabular-nums">
              {formatMessageTime(message.createdAt)}
            </span>
          </div>
          {CHAT_FEATURES.reactions && null}
          {CHAT_FEATURES.convertToTask && null}
          {CHAT_FEATURES.reportIssue && null}
        </div>

        {message.body && (
          <div className="mt-1 text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
            {message.body.split('**').map((part, i) =>
              i % 2 === 1 ? (
                <strong key={i} className="font-semibold text-foreground">
                  {part}
                </strong>
              ) : (
                <span key={i}>{part}</span>
              )
            )}
          </div>
        )}

        {message.attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {message.attachments.map((att) => (
              <MessageAttachmentChip
                key={att.blobId}
                conversationId={conversationId}
                attachment={att}
              />
            ))}
          </div>
        )}

        {CHAT_FEATURES.agentProposalCards && null}
        {CHAT_FEATURES.linkPreviews && null}
        {CHAT_FEATURES.approvalCards && null}
        {CHAT_FEATURES.reactions && null}
      </div>
    </div>
  );
};

interface PendingMessageItemProps {
  pending: PendingMessage;
  currentUser: UserProfile;
  onRetry: (key: string) => void;
}

export const PendingMessageItem: React.FC<PendingMessageItemProps> = ({
  pending,
  currentUser,
  onRetry,
}) => {
  const isFailed = pending.status === 'failed';

  return (
    <div
      className={`flex items-start gap-3 rounded-lg p-3 -mx-3 ${
        isFailed ? 'bg-rose-500/[0.06] border border-rose-500/25' : 'opacity-75'
      }`}
    >
      <UserAvatar user={currentUser} size="md" showPresence />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-semibold text-foreground">{currentUser.name}</span>
          {isFailed ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 dark:text-rose-400">
              <AlertCircle className="h-3.5 w-3.5" />
              Failed to send
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              Sending…
            </span>
          )}
        </div>

        <div className="mt-1 text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
          {pending.body ||
            (pending.attachmentIds.length > 0
              ? `${pending.attachmentIds.length} attachment${pending.attachmentIds.length === 1 ? '' : 's'}`
              : '')}
        </div>

        {isFailed && pending.retryable && (
          <div className="mt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRetry(pending.key)}
              className="h-7 px-2.5 text-xs"
            >
              <RotateCcw className="h-3 w-3" />
              Retry
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};
