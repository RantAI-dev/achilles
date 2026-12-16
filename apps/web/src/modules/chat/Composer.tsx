import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, RotateCcw, Smile, X } from 'lucide-react';
import type { BlobResource } from '../../api/clients/blobs';
import type { Conversation, Message } from '../../api/clients/chat';
import { useChatQueryClient } from '../../api/queries/chatKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { ComposerAddMenu } from './ComposerAddMenu';
import { ComposerSendButton, deleteRecording } from './ComposerSendButton';
import { VoiceLockHint, VoiceProblem, VoiceTrashButton } from './VoiceRecorderParts';
import { VoiceRecordingBar } from './VoiceRecordingBar';
import { useChatNav } from './state/chatNav';
import { discardFailedSends } from './state/discardFailed';
import { sendVoice } from './state/voiceOutbox';
import { canRecordVoice, useRecorder, useVoiceRecorder } from './state/voiceRecorder';
import { NewPollDialog } from './NewPollDialog';
import { useIsPhone } from '../../lib/phone';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { cn } from '../../lib/cn';
import { PHONE_GLASS } from './phoneRoom';
import { formatFileSize } from './chatHelpers';
import { hasMentionAllInText } from './mentionHelpers';
import { MAX_MENTIONS_PER_MESSAGE, pruneMentions } from './state/mentions';
import { COMPOSER_TEXT, ComposerMentionMirror, useComposerMentionMirror } from './ComposerMentionMirror';
import { filterMentionItems, MentionPicker, type MentionPickerItem } from './MentionPicker';
import { ReactionPicker } from './ReactionPicker';
import { isEnterToSend } from '../../lib/enterToSend';
import { useAutosizeTextarea } from './useAutosizeTextarea';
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
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listboxId = useId();
  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();
  const uploadDeps = useMemo(
    () => ({ transport, external: runtime.router.external('chat') }),
    [transport, runtime]
  );

  const draftKey = threadRootId ? `${conversation.id}:thread:${threadRootId}` : conversation.id;
  const { text: draft, attachments, limitNote } = useConversationDraft(draftKey);
  useAutosizeTextarea(inputRef, draft);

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

  const mirror = useComposerMentionMirror(draft, pickedMentions, pickedAll && canMentionAll, pickedGroups, inputRef);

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

  const insertEmoji = (emoji: string) => {
    const el = inputRef.current;
    const start = el?.selectionStart ?? draft.length;
    const nextCaret = start + emoji.length;
    setDraftText(draftKey, draft.slice(0, start) + emoji + draft.slice(el?.selectionEnd ?? start));
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = e.target.value;
    const nextCaret = e.target.selectionStart ?? nextValue.length;
    setDraftText(draftKey, nextValue);
    setCaretPos(nextCaret);

    const nextTrigger = findMentionTrigger(nextValue, nextCaret);
    if (!nextTrigger || nextTrigger.start !== dismissedAtStart) {
      setDismissedAtStart(null);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // A key that confirms an IME candidate belongs to the IME. Safari reports that Enter as keyCode 229
    // with `isComposing` already false (lib/enterToSend.ts).
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape' && !pickerOpen && replyTarget && onCancelReply) {
      // Cancel the quote reply without also closing the thread panel or the room (W2-17).
      e.preventDefault();
      e.stopPropagation();
      onCancelReply();
      return;
    }
    if (isEnterToSend(e) && !(pickerOpen && mentionItems.length > 0)) {
      // A touch keyboard has no Shift+Enter, so there Enter makes the new line and the button sends.
      if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) return;
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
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

    // Shift+Enter keeps adding a line while the mention list is open.
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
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

  const recorder = useVoiceRecorder(draftKey);
  const chatClient = useChatQueryClient();
  const epoch = useSessionEpoch();
  const voicePhase = useRecorder(recorder, (r) => r.phase);
  const voiceProblem = useRecorder(recorder, (r) => r.problem);
  const recording = voicePhase !== 'idle';
  const handsFree = voicePhase === 'locked' || voicePhase === 'review';

  const handleSendVoice = async () => {
    const replyToMessageId = replyTarget?.messageId ?? null;
    const take = await recorder.send();
    if (!take) return;
    // The recording carries the quote from here, so the bar is free for the next message.
    onCancelReply?.();
    sendVoice(draftKey, {
      take,
      deps: uploadDeps,
      keepFailed: threadRootId !== null,
      // A thread keeps a failed message in its outbox; the room must not offer a second Retry for it.
      release: (blobId) => discardFailedSends(chatClient, epoch, conversation.id, blobId),
      send: (blobId) =>
        replyToMessageId !== null ? onSend('', [blobId], undefined, replyToMessageId) : onSend('', [blobId]),
    });
  };

  const isPhone = useIsPhone();
  // Below 1024px the details, the pinned list and a thread cover the room: its composer stays mounted
  // underneath, so a hands-free recording is stopped into review, not left running unseen.
  const docked = useMediaQuery('(min-width: 1024px)');
  const { groupInfoOpen, pinsOpen, openThreadRootId } = useChatNav();
  const covered = (isPhone || !docked) && (groupInfoOpen || pinsOpen || (threadRootId === null && openThreadRootId !== null));
  useEffect(() => {
    if (covered) void recorder.review();
  }, [covered, recorder]);

  const placeholder =
    placeholderOverride ??
    (threadRootId ? 'Reply in thread' : 'Message');
  const clampedActive =
    mentionItems.length > 0 ? Math.max(0, Math.min(activeIndex, mentionItems.length - 1)) : -1;

  return (
    <form ref={composerRef} onSubmit={handleSubmit} className="px-3 pb-3 md:px-6 md:pb-4 max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:z-10 max-md:bg-linear-to-t max-md:from-background max-md:from-40% max-md:to-transparent max-md:pt-3 max-md:pb-[max(env(safe-area-inset-bottom),12px)]">
      <div className="relative mx-auto w-full max-w-[860px]">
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

        {limitNote && (
          <p role="alert" className="mb-2 px-1 text-xs text-amber-700 dark:text-amber-300 max-md:w-fit max-md:rounded-md max-md:bg-background max-md:py-0.5">
            {limitNote}
          </p>
        )}

        {voiceProblem && <VoiceProblem problem={voiceProblem} onClose={() => recorder.dismissProblem()} />}

        <div className="relative flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            aria-label="Attach files"
            onChange={handleFilesSelected}
            className="hidden"
          />
          {handsFree ? (
            <VoiceTrashButton
              onDelete={() => {
                deleteRecording(recorder);
                // The button leaves with the recording; focus goes to the mic that takes its place.
                composerRef.current?.querySelector<HTMLElement>('[data-composer-send]')?.focus();
              }}
            />
          ) : (
            // While the mic is held the field takes this button's room, without a jump.
            <div
              inert={recording}
              className={cn(
                'shrink-0 transition-[opacity,margin] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                recording && '-mr-12 opacity-0 max-md:-mr-[54px]'
              )}
            >
              <ComposerAddMenu
                canPoll={!isGuest && !threadRootId}
                attachDisabled={attachments.length >= MAX_COMPOSER_ATTACHMENTS}
                onAttach={() => fileInputRef.current?.click()}
                onCreatePoll={() => setPollOpen(true)}
              />
            </div>
          )}
          {voicePhase === 'hold' && <VoiceLockHint />}
          <div className={cn('min-w-0 flex-1 rounded-[22px] bg-muted p-1 max-md:rounded-[23px]', isPhone && PHONE_GLASS)}>
            {replyTarget && (
              <QuoteReplyBar target={replyTarget} onCancel={() => onCancelReply?.()} />
            )}

            {attachments.length > 0 && (
              <div className="mb-1.5 flex flex-wrap gap-2 p-1">
                {attachments.map((att) => (
                  <div
                    key={att.localId}
                    className={`inline-flex flex-wrap items-center gap-2 rounded-2xl border px-2.5 py-1.5 text-xs ${
                      att.status === 'failed'
                        ? 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        : 'border-transparent bg-background text-foreground'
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
                    <span className="text-[11px] text-muted-foreground tabular-nums">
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
                    {att.status === 'failed' && (
                      // Own wrapping row: touch users read the whole reason (HTTPS included) without a tooltip.
                      <span className="w-full break-words text-rose-700 dark:text-rose-300">{att.error}</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="relative flex items-end gap-1 pl-2">
              {recording && <VoiceRecordingBar recorder={recorder} phase={voicePhase} />}
              {/* 16 px on phones: iOS zooms the page into any smaller field. */}
              <div className={cn('relative min-w-0 flex-1', recording && 'pointer-events-none')}>
              {mirror.ranges.length > 0 && !recording && (
                <ComposerMentionMirror ref={mirror.ref} text={draft} ranges={mirror.ranges} />
              )}
              <textarea
                ref={inputRef}
                rows={1}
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
                onScroll={mirror.onScroll}
                className={cn(
                  'relative block h-8 max-md:h-9 w-full resize-none bg-transparent placeholder:text-muted-foreground focus:outline-none',
                  COMPOSER_TEXT,
                  // The mirror behind draws the letters; the textarea keeps the caret and selection.
                  mirror.ranges.length > 0 && !recording ? 'text-transparent caret-foreground' : 'text-foreground',
                  recording && 'pointer-events-none opacity-0'
                )}
                // Hidden by sight only, so the focus and the phone's keyboard stay where they are.
                readOnly={recording}
              />
              </div>
              <ReactionPicker
                align="end"
                onSelect={insertEmoji}
                trigger={
                  <Button
                    variant="ghost"
                    size="iconSm"
                    aria-label="Insert emoji"
                    title="Insert emoji"
                    className={cn('shrink-0 rounded-full hover:bg-background max-md:hidden', recording && 'invisible')}
                  >
                    <Smile className="h-[18px] w-[18px]" />
                  </Button>
                }
              />
              <span aria-live="polite" className="sr-only">
                {recording ? (voicePhase === 'review' ? 'Recording stopped' : 'Recording') : ''}
              </span>
              <ComposerSendButton
                mic={trimmed.length === 0 && attachments.length === 0 && canRecordVoice()}
                canSend={canSend}
                recorder={recorder}
                phase={voicePhase}
                onSendVoice={() => void handleSendVoice()}
              />
            </div>
          </div>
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
        <div role="status" data-chat-hint="group-mention" className="mx-auto mt-1.5 w-full max-w-[860px] space-y-0.5 px-2">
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
