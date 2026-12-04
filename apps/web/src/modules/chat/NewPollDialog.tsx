import React, { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { usePostCard } from './state/useMessageActions';
import { defaultIdempotencyKey } from './state/messagePatches';

export const POLL_QUESTION_MAX = 200;
export const POLL_OPTION_MAX = 80;
export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 10;

interface NewPollDialogProps {
  open: boolean;
  conversationId: string;
  isGuest: boolean;
  onOpenChange: (open: boolean) => void;
}

export function pollValidationError(question: string, options: string[]): string | null {
  const q = question.trim();
  if (q.length < 1 || q.length > POLL_QUESTION_MAX) {
    return 'Question must be 1 to 200 characters.';
  }
  const cleaned = options.map((o) => o.trim());
  if (cleaned.length < POLL_MIN_OPTIONS || cleaned.length > POLL_MAX_OPTIONS) {
    return 'A poll needs 2 to 10 options.';
  }
  if (cleaned.some((o) => o.length < 1 || o.length > POLL_OPTION_MAX)) {
    return 'Each option must be 1 to 80 characters.';
  }
  if (new Set(cleaned).size !== cleaned.length) {
    return 'Options must not repeat.';
  }
  return null;
}

/** Creates a `chat.poll` card (docs/chat.md route 26). Hidden for guests. */
export const NewPollDialog: React.FC<NewPollDialogProps> = ({
  open,
  conversationId,
  isGuest,
  onOpenChange,
}) => {
  const { postCard, isPending } = usePostCard(conversationId);
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState<string[]>(['', '']);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // The key of the last attempt and the payload it was sent with. A retry of the same payload reuses
  // the key; a changed payload is a new attempt with a new key.
  const attemptRef = useRef<{ payload: string; key: string } | null>(null);

  useEffect(() => {
    if (open) {
      setQuestion('');
      setOptions(['', '']);
      setErrorMsg(null);
      attemptRef.current = null;
    }
  }, [open]);

  if (isGuest) return null;

  const validation = pollValidationError(question, options);
  const canSubmit = validation === null && !isPending;

  const setOption = (index: number, value: string) => {
    setOptions((prev) => prev.map((o, i) => (i === index ? value : o)));
  };

  const addOption = () => {
    if (options.length >= POLL_MAX_OPTIONS) return;
    setOptions((prev) => [...prev, '']);
  };

  const removeOption = (index: number) => {
    if (options.length <= POLL_MIN_OPTIONS) return;
    setOptions((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setErrorMsg(null);
    try {
      const input = { question: question.trim(), options: options.map((o) => o.trim()) };
      const payload = JSON.stringify(input);
      if (attemptRef.current?.payload !== payload) {
        attemptRef.current = { payload, key: defaultIdempotencyKey() };
      }
      await postCard({
        cardType: 'chat.poll',
        input,
        idempotencyKey: attemptRef.current.key,
      });
      onOpenChange(false);
    } catch (err) {
      setErrorMsg(formatMutationError(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Create poll"
        description="Ask a question and collect votes from the group."
        className="max-w-md p-0 overflow-hidden"
      >
        <form onSubmit={handleSubmit} className="flex flex-col">
          <div className="p-5 space-y-3.5">
            {errorMsg && (
              <p
                role="alert"
                className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                {errorMsg}
              </p>
            )}
            <div>
              <label
                htmlFor="poll-question"
                className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5"
              >
                Question
              </label>
              <input
                id="poll-question"
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                maxLength={POLL_QUESTION_MAX}
                placeholder="What should we decide?"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
              <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">{question.trim().length}/{POLL_QUESTION_MAX}</p>
            </div>
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                Options ({options.length} of {POLL_MAX_OPTIONS})
              </label>
              <div className="space-y-2">
                {options.map((option, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={option}
                      onChange={(e) => setOption(index, e.target.value)}
                      maxLength={POLL_OPTION_MAX}
                      aria-label={`Option ${index + 1}`}
                      placeholder={`Option ${index + 1}`}
                      className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                    />
                    <button
                      type="button"
                      onClick={() => removeOption(index)}
                      disabled={options.length <= POLL_MIN_OPTIONS}
                      aria-label={`Remove option ${index + 1}`}
                      className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent cursor-pointer disabled:opacity-40"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
              {options.length < POLL_MAX_OPTIONS && (
                <button
                  type="button"
                  onClick={addOption}
                  className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add option
                </button>
              )}
              {validation && (
                <p className="mt-2 text-[11px] text-muted-foreground">{validation}</p>
              )}
            </div>
          </div>
          <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {isPending ? 'Creating…' : 'Create poll'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
