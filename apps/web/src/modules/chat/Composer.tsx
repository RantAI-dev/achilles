import React, { useMemo, useRef } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Paperclip, RotateCcw, Send, X } from 'lucide-react';
import type { BlobResource } from '../../api/clients/blobs';
import type { Conversation } from '../../api/clients/chat';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { conversationDisplayName, formatFileSize } from './chatHelpers';
import {
  clearDraft,
  type DraftAttachment,
  MAX_COMPOSER_ATTACHMENTS,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  stageFiles,
  useConversationDraft,
} from './state/composerDrafts';

interface ComposerProps {
  conversation: Conversation;
  onSend: (body: string, attachmentIds: string[]) => Promise<unknown>;
  threadRootId?: string | null;
  placeholder?: string;
}

export const Composer: React.FC<ComposerProps> = ({
  conversation,
  onSend,
  threadRootId = null,
  placeholder: placeholderOverride,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();
  const uploadDeps = useMemo(
    () => ({ transport, external: runtime.router.external('chat') }),
    [transport, runtime]
  );

  const draftKey = threadRootId ? `${conversation.id}:thread:${threadRootId}` : conversation.id;
  const { text: draft, attachments, limitNote } = useConversationDraft(draftKey);

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length === 0) return;
    stageFiles(draftKey, picked, uploadDeps);
  };

  const handleRetryUpload = (localId: string) => {
    retryDraftAttachment(draftKey, localId, uploadDeps);
  };

  const handleRemoveAttachment = (localId: string) => {
    removeDraftAttachment(draftKey, localId, uploadDeps);
  };

  const isUploading = attachments.some((a) => a.status === 'uploading');
  const hasFailed = attachments.some((a) => a.status === 'failed');
  const readyIds = attachments
    .filter((a): a is DraftAttachment & { blob: BlobResource } => a.status === 'ready' && Boolean(a.blob))
    .map((a) => a.blob.id);
  const trimmed = draft.trim();
  // A failed attachment must not be dropped silently: Send stays disabled until it is retried or removed.
  const canSend = !isUploading && !hasFailed && (trimmed.length > 0 || readyIds.length > 0);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    const bodyToSend = trimmed;
    const idsToSend = [...readyIds];
    clearDraft(draftKey);
    void onSend(bodyToSend, idsToSend);
  };

  const label = conversationDisplayName(conversation);
  const placeholder =
    placeholderOverride ??
    (threadRootId
      ? 'Reply in thread...'
      : conversation.kind === 'channel'
        ? `Message #${label}...`
        : `Message ${label}...`);

  return (
    <form onSubmit={handleSubmit} className="p-4 border-t border-border bg-card">
      <div className="relative rounded-lg border border-input bg-background p-2.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {attachments.map((att) => (
              <div
                key={att.localId}
                className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                  att.status === 'failed'
                    ? 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                    : 'border-border bg-muted/40 text-foreground'
                }`}
              >
                {att.status === 'uploading' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground shrink-0" />
                ) : att.status === 'ready' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                )}
                <span className="font-medium truncate max-w-[160px]">{att.file.name}</span>
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {formatFileSize(att.file.size)}
                </span>
                {att.status === 'failed' && (
                  <button
                    type="button"
                    onClick={() => handleRetryUpload(att.localId)}
                    aria-label={`Retry upload ${att.file.name}`}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-rose-500/15 cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleRemoveAttachment(att.localId)}
                  aria-label={`Remove ${att.file.name}`}
                  className="p-0.5 rounded text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {limitNote && (
          <p role="alert" className="mb-2 px-1 text-xs text-amber-700 dark:text-amber-300">
            {limitNote}
          </p>
        )}

        <input
          type="text"
          value={draft}
          onChange={(e) => setDraftText(draftKey, e.target.value)}
          placeholder={placeholder}
          aria-label={threadRootId ? 'Thread reply input' : 'Message input'}
          className="w-full h-9 px-2 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
        />

        <div className="mt-1.5 pt-2 border-t border-border flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              aria-label="Attach files"
              onChange={handleFilesSelected}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={attachments.length >= MAX_COMPOSER_ATTACHMENTS}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
            >
              <Paperclip className="h-3.5 w-3.5" />
              <span>Attach files</span>
            </button>
            <span className="text-xs text-muted-foreground hidden md:inline">
              Press Enter to send
            </span>
          </div>

          <Button type="submit" size="sm" disabled={!canSend}>
            <Send className="h-3.5 w-3.5" />
            Send
          </Button>
        </div>
      </div>
    </form>
  );
};
