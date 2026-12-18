import React, { useEffect, useId, useRef } from 'react';
import { ArrowUp, Sparkles, X } from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import { CopilotPreviewCard, type PreviewEditPatch } from './CopilotPreviewCard';
import type { CopilotActor, CopilotEntry, CopilotRefs } from './types';

const EXAMPLES = [
  'Create task Review launch copy',
  'Buat task Cek materi promo tanpa project',
  'Show blockers',
  'Assign WRK-2 to Jordan Member',
  'Pindahkan WRK-2 ke Website',
  'Buka kalender',
] as const;

export interface CopilotPanelProps {
  variant: 'popover' | 'dialog';
  entries: readonly CopilotEntry[];
  input: string;
  busy: boolean;
  actor: CopilotActor;
  refs: CopilotRefs;
  directory: readonly DirectoryEntryResponse[];
  onInputChange: (value: string) => void;
  onSubmit: (prompt: string) => void;
  onConfirm: (previewId: string) => void;
  onCancel: (previewId: string) => void;
  onEdit: (previewId: string, patch: PreviewEditPatch) => void;
  onOpenResult: (itemId: string) => void;
  onClose?: () => void;
}

export const CopilotPanel: React.FC<CopilotPanelProps> = ({
  variant,
  entries,
  input,
  busy,
  actor,
  refs,
  directory,
  onInputChange,
  onSubmit,
  onConfirm,
  onCancel,
  onEdit,
  onOpenResult,
  onClose,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputId = useId();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (typeof logRef.current?.scrollIntoView === 'function') {
      logRef.current.scrollIntoView({ block: 'end' });
    }
  }, [entries.length]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const prompt = input.trim();
    if (!prompt || busy) return;
    onSubmit(prompt);
  };

  return (
    <div
      className={cn(
        'flex min-h-0 flex-col bg-popover text-popover-foreground',
        variant === 'popover' && 'max-h-[min(78vh,620px)]',
      )}
    >
      {variant === 'popover' && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold tracking-tight text-foreground">Work Copilot</h2>
            <p className="truncate text-[11px] text-muted-foreground">
              Immediate commands · confirm before any change
            </p>
          </div>
          <button
            type="button"
            aria-label="Close Copilot"
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-label="Copilot conversation"
        className={cn(
          'min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3',
          variant === 'popover' ? 'max-h-[min(54vh,400px)]' : 'max-h-[min(52dvh,420px)]',
        )}
      >
        {entries.length === 0 && (
          <div className="space-y-2.5">
            <p className="text-sm leading-relaxed text-fg-2">
              Start one immediate Work command. Nothing is created, moved or assigned until you
              review the preview and confirm.
            </p>
            <div>
              <p className="text-[11px] font-medium text-muted-foreground">Try:</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {EXAMPLES.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => {
                      onInputChange(example);
                      inputRef.current?.focus();
                    }}
                    className="min-h-8 max-w-full rounded-md border border-border bg-background px-2 py-1 text-left text-xs text-foreground transition-colors duration-150 hover:border-primary/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {entries.map((entry) => {
          if (entry.role === 'user') {
            return (
              <div key={entry.id} className="flex flex-col items-end">
                <div className="max-w-[92%] whitespace-pre-line break-words rounded-2xl bg-primary px-3.5 py-2 text-sm leading-relaxed text-primary-foreground">
                  {entry.content}
                </div>
              </div>
            );
          }
          return (
            <div key={entry.id} className="flex w-full flex-col items-start">
              <div
                role={entry.tone === 'error' ? 'alert' : undefined}
                className={cn(
                  'w-full break-words rounded-xl border px-3 py-2.5 text-sm leading-relaxed',
                  entry.tone === 'error'
                    ? 'border-destructive/30 bg-destructive/5 text-foreground'
                    : 'border-border bg-muted/40 text-foreground',
                )}
              >
                <div className="whitespace-pre-line">{entry.content}</div>
                {entry.preview && (
                  <CopilotPreviewCard
                    preview={entry.preview}
                    directory={directory}
                    actor={actor}
                    refs={refs}
                    onConfirm={onConfirm}
                    onCancel={onCancel}
                    onEdit={onEdit}
                    onOpenResult={onOpenResult}
                  />
                )}
              </div>
            </div>
          );
        })}

        {busy && (
          <p role="status" className="text-xs text-muted-foreground">
            Working…
          </p>
        )}
      </div>

      <form
        onSubmit={submit}
        className="flex shrink-0 items-end gap-2 border-t border-border bg-popover px-3 py-2.5"
      >
        <label htmlFor={inputId} className="sr-only">
          Ask Work Copilot
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          aria-label="Ask Work Copilot"
          name="work-copilot-command"
          autoComplete="off"
          placeholder="Create task, assign, move, show blockers…"
          value={input}
          disabled={busy}
          onChange={(event) => onInputChange(event.target.value)}
          className={`${inputClass} h-9 min-w-0 flex-1 bg-background text-foreground max-md:h-11`}
        />
        <Button
          type="submit"
          size="iconSm"
          aria-label="Send command"
          disabled={busy || !input.trim()}
          className="h-9 w-9 shrink-0 max-md:h-11 max-md:w-11"
        >
          <ArrowUp className="h-4 w-4" aria-hidden="true" />
        </Button>
      </form>
    </div>
  );
};
