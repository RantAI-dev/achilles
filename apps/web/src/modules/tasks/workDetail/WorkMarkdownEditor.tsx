// Lazy wrapper around MarkdownEditor (keeping TipTap out of the first page / read-only chunks)
// plus a near-limit character notice for the 20,000-character Work description limit.
import React, { Suspense } from 'react';
import type { MarkdownEditorProps } from '../../../components/markdown/types';
import { cn } from '../../../lib/cn';

const EditorChunk = React.lazy(() =>
  import('../../../components/markdown/MarkdownEditor').then((mod) => ({
    default: mod.MarkdownEditor,
  })),
);

export const WorkMarkdownEditor: React.FC<MarkdownEditorProps> = (props) => {
  const minHeightRem = Math.max(2, props.minRows ?? 4) * 1.5;
  return (
    <Suspense
      fallback={
        <div
          role="status"
          aria-label="Loading editor"
          style={{ minHeight: `${minHeightRem + 2.5}rem` }}
          className={cn(
            'flex items-center justify-center rounded-md border border-input bg-muted/20 px-3 py-2 text-xs text-fg-3',
            props.className,
          )}
        >
          Loading editor…
        </div>
      }
    >
      <EditorChunk {...props} />
    </Suspense>
  );
};

/** Shows a clear remaining-character message when approaching the limit (within 10%). */
export const DescriptionCharNotice: React.FC<{ length: number; maxLength: number }> = ({
  length,
  maxLength,
}) => {
  const remaining = maxLength - length;
  const nearThreshold = Math.min(2000, Math.floor(maxLength * 0.1));
  if (remaining < 0 || remaining > nearThreshold) return null;
  return (
    <p role="status" aria-live="polite" className="text-right text-xs tabular-nums text-fg-2">
      {remaining.toLocaleString()} {remaining === 1 ? 'character' : 'characters'} remaining (
      {length.toLocaleString()} / {maxLength.toLocaleString()})
    </p>
  );
};
