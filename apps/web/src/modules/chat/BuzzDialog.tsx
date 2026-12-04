import React, { useEffect, useState } from 'react';
import { Check, Globe, Loader2, Users, Zap } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { syntheticUserProfile } from './chatHelpers';
import type { BuzzTarget, MentionCandidate } from './mentionBuzzTypes';

export interface BuzzDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: readonly MentionCandidate[];
  onBuzz: (target: BuzzTarget) => Promise<unknown> | unknown;
  submitting?: boolean;
  error?: string | null;
}

type BuzzMode = 'all' | 'selected';

/**
 * Modal for sending an Urgent Buzz to everyone in the conversation or a selected checklist.
 */
export const BuzzDialog: React.FC<BuzzDialogProps> = ({
  open,
  onOpenChange,
  candidates,
  onBuzz,
  submitting = false,
  error = null,
}) => {
  const [mode, setMode] = useState<BuzzMode>('all');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setMode('all');
      setSelectedIds([]);
      setPending(false);
      setLocalError(null);
    }
  }, [open]);

  const busy = submitting || pending;
  const canSubmit =
    !busy &&
    (mode === 'all' ? candidates.length > 0 : selectedIds.length > 0);

  const toggleCandidate = (userId: string) => {
    setSelectedIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setLocalError(null);
    setPending(true);
    try {
      const target: BuzzTarget =
        mode === 'all' ? { isAll: true } : { recipientIds: selectedIds };
      const sent = await onBuzz(target);
      // Exactly `false` means the buzz failed (already reported): keep the dialog open with the
      // selection so it can be retried.
      if (sent !== false) onOpenChange(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not send urgent buzz.');
    } finally {
      setPending(false);
    }
  };

  const displayError = localError ?? error;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Send Urgent Buzz"
        description="Highlight this message as urgent until recipients acknowledge it."
        className="max-w-md p-0 overflow-hidden max-h-[82vh] flex flex-col"
      >
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            {displayError && (
              <p
                role="alert"
                className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                {displayError}
              </p>
            )}

            <div role="radiogroup" aria-label="Buzz recipients" className="grid grid-cols-2 gap-2">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'all'}
                onClick={() => setMode('all')}
                className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  mode === 'all'
                    ? 'border-amber-500/60 bg-amber-500/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/50'
                }`}
              >
                <Users className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">Everyone</div>
                  <div className="text-[11px] text-muted-foreground tabular-nums">
                    {candidates.length} {candidates.length === 1 ? 'member' : 'members'}
                  </div>
                </div>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={mode === 'selected'}
                onClick={() => setMode('selected')}
                className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  mode === 'selected'
                    ? 'border-amber-500/60 bg-amber-500/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/50'
                }`}
              >
                <Check className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">Select members</div>
                  <div className="text-[11px] text-muted-foreground tabular-nums">
                    {selectedIds.length} selected
                  </div>
                </div>
              </button>
            </div>

            {mode === 'selected' && (
              <div
                aria-label="Member checklist"
                className="rounded-lg border border-border divide-y divide-border max-h-56 overflow-y-auto"
              >
                {candidates.length === 0 ? (
                  <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                    No other members available to buzz.
                  </p>
                ) : (
                  candidates.map((c) => {
                    const checked = selectedIds.includes(c.userId);
                    return (
                      <label
                        key={c.userId}
                        className="flex items-center justify-between gap-2.5 px-3 py-2 cursor-pointer [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/40 transition-colors duration-100"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleCandidate(c.userId)}
                            className="h-4 w-4 rounded border-input accent-primary cursor-pointer shrink-0"
                          />
                          <UserAvatar
                            user={syntheticUserProfile(c.userId, c.displayName)}
                            size="xs"
                          />
                          <span className="text-sm text-foreground truncate">{c.displayName}</span>
                        </div>
                        {c.isExternal && (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                            <Globe className="h-2.5 w-2.5" />
                            External
                          </span>
                        )}
                      </label>
                    );
                  })
                )}
              </div>
            )}
          </div>

          <div className="px-5 py-3.5 border-t border-border bg-muted/30 flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {busy ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Sending…</span>
                </>
              ) : (
                <>
                  <Zap className="h-3.5 w-3.5" />
                  <span>Send Buzz</span>
                </>
              )}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
