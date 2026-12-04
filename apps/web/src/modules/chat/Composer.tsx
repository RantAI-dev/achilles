import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Paperclip, RotateCcw, Send, X } from 'lucide-react';
import type { BlobResource } from '../../api/clients/blobs';
import type { Conversation } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { CHAT_FEATURES } from './chatFeatures';
import { conversationDisplayName, formatFileSize } from './chatHelpers';
import { useUploadAttachment } from './state/useChat';

const MAX_ATTACHMENTS = 10;

interface DraftAttachment {
  localId: string;
  file: File;
  status: 'uploading' | 'ready' | 'failed';
  blob?: BlobResource;
  error?: string;
}

interface ComposerProps {
  conversation: Conversation;
  onSend: (body: string, attachmentIds: string[]) => Promise<unknown>;
}

let attachmentSeq = 0;

export const Composer: React.FC<ComposerProps> = ({ conversation, onSend }) => {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [limitNote, setLimitNote] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const convIdRef = useRef(conversation.id);
  const uploadAttachment = useUploadAttachment();

  useEffect(() => {
    convIdRef.current = conversation.id;
    setDraft('');
    setAttachments([]);
    setLimitNote(null);
  }, [conversation.id]);

  const startUpload = async (localId: string, file: File, targetConvId: string) => {
    try {
      const blob = await uploadAttachment.mutateAsync(file);
      if (convIdRef.current !== targetConvId) return;
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: 'ready', blob, error: undefined } : item
        )
      );
    } catch (err) {
      if (convIdRef.current !== targetConvId) return;
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: 'failed', error: formatMutationError(err) }
            : item
        )
      );
    }
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length === 0) return;

    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setLimitNote(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }

    const accepted = picked.slice(0, remaining);
    if (picked.length > remaining) {
      setLimitNote(`Only the first ${remaining} file(s) were added (max ${MAX_ATTACHMENTS}).`);
    } else {
      setLimitNote(null);
    }

    const targetConvId = conversation.id;
    const added: DraftAttachment[] = accepted.map((file) => {
      attachmentSeq += 1;
      return {
        localId: `att-${attachmentSeq}`,
        file,
        status: 'uploading',
      };
    });

    setAttachments((prev) => [...prev, ...added]);
    for (const item of added) {
      void startUpload(item.localId, item.file, targetConvId);
    }
  };

  const handleRetryUpload = (localId: string) => {
    const target = attachments.find((a) => a.localId === localId);
    if (!target) return;
    setAttachments((prev) =>
      prev.map((a) =>
        a.localId === localId ? { ...a, status: 'uploading', error: undefined } : a
      )
    );
    void startUpload(localId, target.file, conversation.id);
  };

  const handleRemoveAttachment = (localId: string) => {
    setAttachments((prev) => prev.filter((a) => a.localId !== localId));
    setLimitNote(null);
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
    setDraft('');
    setAttachments([]);
    setLimitNote(null);
    void onSend(bodyToSend, idsToSend);
  };

  const label = conversationDisplayName(conversation);
  const placeholder =
    conversation.kind === 'channel' ? `Message #${label}...` : `Message ${label}...`;

  return (
    <form onSubmit={handleSubmit} className="p-4 border-t border-border bg-card">
      <div className="relative rounded-lg border border-input bg-background p-2.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
        {CHAT_FEATURES.agentsInChat && null}
        {CHAT_FEATURES.linkPreviews && null}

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
          onChange={(e) => setDraft(e.target.value)}
          placeholder={placeholder}
          aria-label="Message input"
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
              disabled={attachments.length >= MAX_ATTACHMENTS}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
            >
              <Paperclip className="h-3.5 w-3.5" />
              <span>Attach files</span>
            </button>
            {CHAT_FEATURES.buzzUrgent && null}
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
