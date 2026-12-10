import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { AlertCircle, CheckCircle2, Loader2, Paperclip, Plus, RotateCcw, Send, BarChart3, X } from 'lucide-react';
import type { BlobResource } from '../../api/clients/blobs';
import type { Conversation, Message } from '../../api/clients/chat';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { Button, buttonVariants } from '../../components/ui/button';
import { NewPollDialog } from './NewPollDialog';
import { conversationDisplayName, formatFileSize } from './chatHelpers';
import { hasMentionAllInText } from './mentionHelpers';
import { MAX_MENTIONS_PER_MESSAGE, pruneMentions } from './state/mentions';
import { filterMentionItems, MentionPicker, type MentionPickerItem } from './MentionPicker';
import { useComposerHeight } from './useComposerHeight';
import type { ComposerMentions, MentionCandidate, PickedMention } from './mentionBuzzTypes';
import {
  groupMentionHintLines,
  pruneGroupMentions,
  type PickedGroupMention,
} from './mentionGroups';
import { useMentionGroups } from './state/useMentionGroups';
import { QuoteReplyBar } from './QuoteReplyBar';
import type { QuoteReplyTarget } from './state/quoteReply';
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
  onSend: (
    body: string,
    attachmentIds: string[],
    mentions?: ComposerMentions,
    replyToMessageId?: string | null
  ) => Promise<unknown>;
  threadRootId?: string | null;
  placeholder?: string;
  mentionCandidates?: readonly MentionCandidate[];
  canMentionAll?: boolean;
  /** Guests never see the poll entry (PR3b). When omitted, `canMentionAll={false}` stands in. */
  isGuest?: boolean;
  /** The quote-reply bar's target (W2-17); the room or thread owns it across sends and retries. */
  replyTarget?: QuoteReplyTarget | null;
  onCancelReply?: () => void;
}

interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const atIndex = before.lastIndexOf('@');
  if (atIndex === -1) return null;
  if (atIndex > 0 && !/\s/.test(before[atIndex - 1] ?? '')) return null;
  const query = before.slice(atIndex + 1);
  if (query.includes('\n')) return null;
  return { start: atIndex, end: safeCaret, query };
}

export const Composer: React.FC<ComposerProps> = ({
  conversation,
  onSend,
  threadRootId = null,
  placeholder: placeholderOverride,
  mentionCandidates = [],
  canMentionAll = true,
  isGuest: isGuestProp,
  replyTarget = null,
  onCancelReply,
}) => {
  // Production passes canMentionAll={!isGuest}, so an omitted isGuest still hides the poll for guests.
  const isGuest = isGuestProp ?? !canMentionAll;
  const [pollOpen, setPollOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();
  const uploadDeps = useMemo(
    () => ({ transport, external: runtime.router.external('chat') }),
    [transport, runtime]
  );

  const draftKey = threadRootId ? `${conversation.id}:thread:${threadRootId}` : conversation.id;
  const { text: draft, attachments, limitNote } = useConversationDraft(draftKey);

  const [pickedMentions, setPickedMentions] = useState<PickedMention[]>([]);
  const [pickedAll, setPickedAll] = useState(false);
  const [pickedGroups, setPickedGroups] = useState<PickedGroupMention[]>([]);
  // Sender-only hints from the last send: members of a mentioned group who were not notified.
  const [groupHints, setGroupHints] = useState<string[]>([]);
  const [caretPos, setCaretPos] = useState<number | null>(null);
  const [dismissedAtStart, setDismissedAtStart] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const composerRef = useComposerHeight();

  useEffect(() => {
    setPickedMentions([]);
    setPickedAll(false);
    setPickedGroups([]);
    setGroupHints([]);
    setCaretPos(null);
    setDismissedAtStart(null);
    setActiveIndex(0);
  }, [draftKey]);

  const mentionTrigger = useMemo(
    () => findMentionTrigger(draft, caretPos ?? draft.length),
    [draft, caretPos]
  );

  // Groups are fetched only once an `@` is open, and never for guests, who cannot list them.
  const mentionGroups = useMentionGroups(!isGuest && mentionTrigger !== null);

  const mentionItems = useMemo(
    () =>
      mentionTrigger
        ? filterMentionItems(mentionCandidates, mentionTrigger.query, canMentionAll, mentionGroups)
        : [],
    [mentionCandidates, mentionTrigger, canMentionAll, mentionGroups]
  );

  const hasAnyCandidates =
    mentionCandidates.length > 0 || canMentionAll || mentionGroups.length > 0;
  // The server rejects sends with more than 50 mention ids, and a retry would resend them, so the
  // picker stops being offered once 50 distinct mentions are picked (typing text still works).
  const mentionLimitReached =
    new Set(pickedMentions.map((m) => m.userId)).size >= MAX_MENTIONS_PER_MESSAGE;
  const pickerOpen = Boolean(
    mentionTrigger &&
      hasAnyCandidates &&
      !mentionLimitReached &&
      dismissedAtStart !== mentionTrigger.start &&
      !(mentionTrigger.query.includes(' ') && mentionItems.length === 0)
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [mentionTrigger?.start, mentionTrigger?.query]);

  // Each Reply choice makes a new target object, so this also runs when a bar is already open and
  // only its text changes (W2-17).
  useEffect(() => {
    if (replyTarget) inputRef.current?.focus();
  }, [replyTarget]);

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

  const handleSelectMention = (item: MentionPickerItem) => {
    if (!mentionTrigger) return;
    const inserted = `@${item.displayName} `;
    const nextText =
      draft.slice(0, mentionTrigger.start) + inserted + draft.slice(mentionTrigger.end);
    const nextCaret = mentionTrigger.start + inserted.length;

    setDraftText(draftKey, nextText);
    setCaretPos(nextCaret);
    setDismissedAtStart(mentionTrigger.start);

    if (item.kind === 'all') {
      setPickedAll(true);
    } else if (item.kind === 'group') {
      setPickedGroups((prev) =>
        prev.some((g) => g.groupId === item.groupId)
          ? prev
          : [...prev, { groupId: item.groupId, handle: item.displayName }]
      );
    } else {
      // Guard against picks racing the re-render that closes the picker at the cap.
      setPickedMentions((prev) => {
        if (new Set(prev.map((m) => m.userId)).size >= MAX_MENTIONS_PER_MESSAGE) return prev;
        return [...prev, { userId: item.userId, displayName: item.displayName }];
      });
    }

    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    const nextCaret = e.target.selectionStart ?? nextValue.length;
    setDraftText(draftKey, nextValue);
    setCaretPos(nextCaret);

    const nextTrigger = findMentionTrigger(nextValue, nextCaret);
    if (!nextTrigger || nextTrigger.start !== dismissedAtStart) {
      setDismissedAtStart(null);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && !pickerOpen && replyTarget && onCancelReply) {
      // Cancel the quote reply without also closing the thread panel or the room (W2-17).
      e.preventDefault();
      e.stopPropagation();
      onCancelReply();
      return;
    }
    if (!pickerOpen) return;

    if (e.key === 'ArrowDown') {
      if (mentionItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % mentionItems.length);
      return;
    }

    if (e.key === 'ArrowUp') {
      if (mentionItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + mentionItems.length) % mentionItems.length);
      return;
    }

    if (e.key === 'Enter' || e.key === 'Tab') {
      if (mentionItems.length === 0) return;
      e.preventDefault();
      const clamped = Math.max(0, Math.min(activeIndex, mentionItems.length - 1));
      const item = mentionItems[clamped];
      if (item) handleSelectMention(item);
      return;
    }

    if (e.key === 'Escape' && mentionTrigger) {
      e.preventDefault();
      e.stopPropagation();
      setDismissedAtStart(mentionTrigger.start);
    }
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
    const mentionUserIds = pruneMentions(bodyToSend, pickedMentions);
    const hasMentionAll = Boolean(pickedAll && canMentionAll && hasMentionAllInText(bodyToSend));
    const mentionGroupIds = pruneGroupMentions(bodyToSend, pickedGroups);
    const sentGroups = pickedGroups.filter((g) => mentionGroupIds.includes(g.groupId));
    const hasMentions = mentionUserIds.length > 0 || hasMentionAll || mentionGroupIds.length > 0;

    clearDraft(draftKey);
    setPickedMentions([]);
    setPickedAll(false);
    setPickedGroups([]);
    setGroupHints([]);
    setCaretPos(null);
    setDismissedAtStart(null);

    // Without a group the mentions object keeps its W2-1 shape, which the send callers compare;
    // the quote id rides as a 4th argument only while a reply bar is open (W2-17).
    const mentions: ComposerMentions = {
      mentionUserIds,
      hasMentionAll,
      ...(mentionGroupIds.length > 0 ? { mentionGroupIds } : {}),
    };
    const replyToMessageId = replyTarget?.messageId ?? null;
    const sending =
      hasMentions && replyToMessageId !== null
        ? onSend(bodyToSend, idsToSend, mentions, replyToMessageId)
        : hasMentions
          ? onSend(bodyToSend, idsToSend, mentions)
          : replyToMessageId !== null
            ? onSend(bodyToSend, idsToSend, undefined, replyToMessageId)
            : onSend(bodyToSend, idsToSend);
    void Promise.resolve(sending).then((result) => {
      const notices = (result as Message | null | undefined)?.groupMentionNotices ?? [];
      if (notices.length > 0) {
        setGroupHints(
          groupMentionHintLines(
            notices,
            (groupId) => sentGroups.find((g) => g.groupId === groupId)?.handle ?? null
          )
        );
      }
    });
  };

  const label = conversationDisplayName(conversation);
  const placeholder =
    placeholderOverride ??
    (threadRootId
      ? 'Reply in thread...'
      : conversation.kind === 'channel'
        ? `Message #${label}...`
        : `Message ${label}...`);
  const clampedActive =
    mentionItems.length > 0 ? Math.max(0, Math.min(activeIndex, mentionItems.length - 1)) : -1;

  return (
    <form ref={composerRef} onSubmit={handleSubmit} className="p-4 border-t border-border bg-card">
      <div className="relative rounded-lg border border-input bg-background p-2.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
        <MentionPicker
          open={pickerOpen}
          query={mentionTrigger?.query ?? ''}
          candidates={mentionCandidates}
          groups={mentionGroups}
          canMentionAll={canMentionAll}
          activeIndex={activeIndex}
          listboxId={listboxId}
          onActiveIndexChange={setActiveIndex}
          onSelect={handleSelectMention}
        />

        {replyTarget && (
          <QuoteReplyBar target={replyTarget} onCancel={() => onCancelReply?.()} />
        )}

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
                  <>
                    {/* The error text is the user-facing reason, e.g. the secure-context HTTPS message. */}
                    <span
                      className="max-w-[220px] truncate text-rose-700 dark:text-rose-300"
                      title={att.error}
                    >
                      {att.error}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRetryUpload(att.localId)}
                      aria-label={`Retry upload ${att.file.name}`}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-rose-500/15 cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Retry
                    </button>
                  </>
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
          ref={inputRef}
          type="text"
          value={draft}
          onChange={handleInputChange}
          onKeyDown={handleInputKeyDown}
          onClick={(e) => setCaretPos(e.currentTarget.selectionStart)}
          placeholder={placeholder}
          aria-label={threadRootId ? 'Thread reply input' : 'Message input'}
          aria-expanded={pickerOpen}
          aria-controls={pickerOpen ? listboxId : undefined}
          aria-activedescendant={
            pickerOpen && clampedActive >= 0 ? `${listboxId}-opt-${clampedActive}` : undefined
          }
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
            {!isGuest && !threadRootId && (
              <Menu.Root>
                <Menu.Trigger
                  aria-label="Add to message"
                  className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
                >
                  <Plus className="h-4 w-4" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner sideOffset={6} align="end" className="z-50">
                    <Menu.Popup className="w-48 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                      <Menu.Item
                        onClick={() => setPollOpen(true)}
                        className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium cursor-pointer outline-none data-[highlighted]:bg-accent"
                      >
                        <BarChart3 className="h-4 w-4" />
                        <span>Create poll</span>
                      </Menu.Item>
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}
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
      {!isGuest && !threadRootId && (
        <NewPollDialog
          open={pollOpen}
          conversationId={conversation.id}
          isGuest={isGuest}
          onOpenChange={setPollOpen}
        />
      )}
      {groupHints.length > 0 && (
        <div role="status" data-chat-hint="group-mention" className="mt-1.5 space-y-0.5">
          {groupHints.map((line, index) => (
            <p key={index} className="text-xs text-muted-foreground">
              {line}
            </p>
          ))}
        </div>
      )}
    </form>
  );
};
