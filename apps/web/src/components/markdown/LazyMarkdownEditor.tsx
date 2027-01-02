import React, { Suspense } from 'react';
import { cn } from '../../lib/cn';
import { lazyWithRetry } from '../../lib/lazyLoad';
import { LazyLoadBoundary } from '../lazy/LazyLoadBoundary';
import type { MarkdownEditorProps } from './types';

const LoadedMarkdownEditor = lazyWithRetry(() =>
  import('./MarkdownEditor').then((mod) => ({ default: mod.MarkdownEditor })),
);

/**
 * Lazy-loaded MarkdownEditor entry point so screens that import `components/markdown`
 * (or only render MarkdownView) do not pull TipTap into the initial page bundle.
 * The fallback matches the toolbar and body height so there is no layout shift on load.
 */
export const MarkdownEditor: React.FC<MarkdownEditorProps> = (props) => {
  const minHeightRem = Math.max(2, props.minRows ?? 4) * 1.5;
  return (
    <LazyLoadBoundary compact label="the editor">
    <Suspense
      fallback={
        <div
          aria-busy="true"
          aria-label={props.ariaLabel ?? 'Description'}
          className={cn(
            'overflow-hidden rounded-md border border-input bg-background',
            props.disabled && 'bg-muted/30 text-fg-2',
            props.className,
          )}
        >
          <div className="h-[52px] border-b border-border bg-muted/30 sm:h-[40px]" />
          <div
            style={{ minHeight: `${minHeightRem}rem` }}
            className="px-3 py-2.5 text-sm text-fg-3"
          >
            {props.value ? '' : (props.placeholder ?? '')}
          </div>
        </div>
      }
    >
      <LoadedMarkdownEditor {...props} />
    </Suspense>
    </LazyLoadBoundary>
  );
};
