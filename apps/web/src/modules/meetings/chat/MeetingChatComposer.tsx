import React, { useEffect, useRef } from 'react';
import { ArrowUp } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { clearDraft, setDraftText, useConversationDraft } from '../../chat/state/composerDrafts';
import {
  MEETING_CHAT_MAX_CHARS,
  countCodePoints,
  formatMeetingChatCounter,
  meetingDraftKey,
  sanitizeMeetingMessageBody,
} from './meetingChatRows';

// Five lines at text-sm/leading-5 (20 px each) plus the textarea's py-2 (16 px).
const MAX_TEXTAREA_HEIGHT_PX = 116;

interface MeetingChatComposerProps {
  currentUserId: string;
  meetingId: string;
  /** Read-only keeps the draft and focus (host switched chat off); it only blocks sending. */
  readOnly?: boolean;
  onSend: (body: string) => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

/** The meeting chat box: a growing textarea whose draft outlives the panel. Enter sends. */
export const MeetingChatComposer: React.FC<MeetingChatComposerProps> = ({
  currentUserId,
  meetingId,
  readOnly = false,
  onSend,
  textareaRef,
}) => {
  const draftKey = meetingDraftKey(currentUserId, meetingId);
  const { text: draft } = useConversationDraft(draftKey);
  const ownRef = useRef<HTMLTextAreaElement | null>(null);

  const setTextareaRef = (el: HTMLTextAreaElement | null) => {
    ownRef.current = el;
    if (textareaRef) textareaRef.current = el;
  };

  useEffect(() => {
    const el = ownRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT_PX ? 'auto' : 'hidden';
  }, [draft]);

  const body = sanitizeMeetingMessageBody(draft);
  const charCount = countCodePoints(body);
  const counter = formatMeetingChatCounter(charCount);
  const canSend = !readOnly && body.length > 0 && charCount <= MEETING_CHAT_MAX_CHARS;

  const submit = () => {
    if (!canSend) return;
    onSend(draft);
    clearDraft(draftKey);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // Enter that confirms an IME composition candidate chooses text; it must not send.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    e.preventDefault();
    submit();
  };

  return (
    <form
      data-vaul-no-drag
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="shrink-0 bg-card px-3 pb-3 pt-1"
    >
      {/* The counter shows only near the limit; Enter sends, as in Chat. */}
      {counter && <p className="mb-1 px-3 text-right text-xs text-muted-foreground tabular-nums">{counter}</p>}
      {/* The Chat composer's pill: grey, no border, a round send button inside on the right. */}
      <div className="flex items-end gap-1 rounded-[22px] bg-muted p-1 pl-3">
        <textarea
          ref={setTextareaRef}
          data-meeting-chat-composer
          value={draft}
          readOnly={readOnly}
          onChange={(e) => setDraftText(draftKey, e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Message"
          aria-label="Message"
          rows={1}
          className="block max-h-[116px] min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm leading-5 text-foreground placeholder:text-muted-foreground read-only:opacity-60 focus:outline-none"
        />
        <Button
          type="submit"
          size="iconSm"
          disabled={!canSend}
          aria-label="Send message"
          className="shrink-0 rounded-full disabled:opacity-30"
        >
          <ArrowUp className="h-[18px] w-[18px]" aria-hidden="true" />
        </Button>
      </div>
    </form>
  );
};
