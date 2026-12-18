import React from 'react';
import { Sparkles } from 'lucide-react';
import { cn } from '../../../../lib/cn';
import { CopilotPreviewCard } from './CopilotPreviewCard';
import type { ServerWorkCommandsController } from './useServerWorkCommands';

export interface ServerWorkCommandListProps {
  controller: ServerWorkCommandsController;
  variant?: 'inline' | 'drawer';
}

/** Renders API Work Copilot entries inside the global drawer and inline Home conversation. */
export const ServerWorkCommandList: React.FC<ServerWorkCommandListProps> = ({
  controller,
  variant = 'drawer',
}) => {
  const { entries, actor, refs, busy, confirm, cancel, edit, openResult } = controller;
  if (entries.length === 0) return null;
  const isInline = variant === 'inline';
  return (
    <div className={cn(isInline ? 'space-y-5' : 'space-y-3.5')}>
      {entries.map((entry) => {
        const isUser = entry.role === 'user';
        return (
          <div
            key={entry.id}
            className={cn('flex flex-col', isUser ? 'items-end' : 'items-start')}
          >
            {isUser ? (
              <div
                className={cn(
                  'rounded-2xl bg-primary text-primary-foreground text-sm leading-relaxed',
                  isInline
                    ? 'max-w-[82%] px-4 py-2.5'
                    : 'max-w-[92%] rounded-xl px-3.5 py-2.5',
                )}
              >
                <div className="whitespace-pre-line">{entry.content}</div>
              </div>
            ) : (
              <div
                className={cn(
                  'w-full text-sm leading-relaxed text-foreground',
                  isInline
                    ? 'rounded-2xl border border-border/80 bg-card/60 px-4 py-3.5'
                    : 'max-w-[92%] rounded-xl border border-border bg-muted/40 px-3.5 py-2.5',
                )}
              >
                {isInline && (
                  <div className="mb-2 flex items-center gap-2">
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                    </span>
                    <span className="text-xs font-semibold text-foreground">Copilot</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {entry.timestamp}
                    </span>
                  </div>
                )}
                <div
                  role={entry.tone === 'error' ? 'alert' : undefined}
                  className="whitespace-pre-line"
                >
                  {entry.content}
                </div>
                {entry.preview && (
                  <CopilotPreviewCard
                    preview={entry.preview}
                    directory={refs.directory}
                    actor={actor}
                    refs={refs}
                    onConfirm={(previewId) => void confirm(previewId)}
                    onCancel={cancel}
                    onEdit={edit}
                    onOpenResult={openResult}
                  />
                )}
              </div>
            )}
            {(isUser || !isInline) && (
              <span className="mt-1 px-1 text-xs tabular-nums text-muted-foreground">
                {entry.timestamp}
              </span>
            )}
          </div>
        );
      })}
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          Working…
        </p>
      )}
    </div>
  );
};
