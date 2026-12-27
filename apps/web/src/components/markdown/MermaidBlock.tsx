import React, { useEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { useNearViewport } from '../../lib/useNearViewport';
import { renderMermaidSvg, useIsDarkMode } from './mermaidLoader';

interface MermaidBlockProps {
  source: string;
  /** Compact mode used for live preview beneath a mermaid code block in the editor. */
  compact?: boolean;
  className?: string;
}

function svgToImageUrl(svg: string): { url: string; release?: () => void } {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    return { url, release: () => URL.revokeObjectURL(url) };
  }
  return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` };
}

export const MermaidBlock: React.FC<MermaidBlockProps> = ({ source, compact = false, className }) => {
  const { ref, near } = useNearViewport<HTMLDivElement>('200px');
  const dark = useIsDarkMode();
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeReleaseRef = useRef<(() => void) | undefined>(undefined);

  const trimmed = source.trim();

  // Always revoke any live blob URL on unmount.
  useEffect(() => {
    return () => {
      activeReleaseRef.current?.();
      activeReleaseRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (!trimmed) {
      activeReleaseRef.current?.();
      activeReleaseRef.current = undefined;
      setImageUrl(null);
      setError(null);
      return;
    }
    if (!near) return;

    const controller = new AbortController();
    let cancelled = false;
    // Keep the previous good image visible while the updated diagram renders so editing does not flicker.
    setError(null);

    renderMermaidSvg(trimmed, dark, controller.signal)
      .then((svg) => {
        if (cancelled) return;
        const created = svgToImageUrl(svg);
        const previousRelease = activeReleaseRef.current;
        activeReleaseRef.current = created.release;
        setImageUrl(created.url);
        setError(null);
        previousRelease?.();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Diagram could not be rendered.';
        activeReleaseRef.current?.();
        activeReleaseRef.current = undefined;
        setImageUrl(null);
        setError(message);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [near, trimmed, dark]);

  if (!trimmed) {
    return compact ? (
      <div ref={ref} />
    ) : (
      <div ref={ref}>
        <pre className={cn('overflow-x-auto rounded-md border border-border bg-muted/50 p-3 font-mono text-xs', className)}>
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  if (error) {
    return (
      <div ref={ref} className={cn('rounded-md border border-border bg-muted/30', className)}>
        <p role="status" className="border-b border-border px-3 py-1.5 text-xs text-destructive">
          {error}
        </p>
        {!compact && (
          <pre className="overflow-x-auto p-3 font-mono text-xs text-foreground">
            <code>{source}</code>
          </pre>
        )}
      </div>
    );
  }

  if (compact) {
    return (
      <div ref={ref} className={cn('overflow-x-auto px-3 py-2.5', className)}>
        {imageUrl ? (
          <div className="flex justify-center">
            <img
              src={imageUrl}
              alt="Mermaid diagram preview"
              draggable={false}
              className="block h-auto max-w-full"
            />
          </div>
        ) : (
          <div className="py-3 text-center text-xs text-fg-3">Rendering diagram…</div>
        )}
      </div>
    );
  }

  return (
    <div ref={ref} className={cn('rounded-md border border-border bg-background', className)}>
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/35 px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-fg-2">mermaid</span>
        <div role="group" aria-label="Diagram view" className="inline-flex items-center gap-1">
          <button
            type="button"
            aria-pressed={mode === 'diagram'}
            onClick={() => setMode('diagram')}
            className={cn(
              'h-6 rounded px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              mode === 'diagram'
                ? 'bg-accent text-foreground'
                : 'text-fg-2 hover:bg-hover hover:text-foreground',
            )}
          >
            Diagram
          </button>
          <button
            type="button"
            aria-pressed={mode === 'source'}
            onClick={() => setMode('source')}
            className={cn(
              'h-6 rounded px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              mode === 'source'
                ? 'bg-accent text-foreground'
                : 'text-fg-2 hover:bg-hover hover:text-foreground',
            )}
          >
            Source
          </button>
        </div>
      </div>
      {mode === 'source' ? (
        <pre className="overflow-x-auto p-3 font-mono text-xs text-foreground">
          <code>{source}</code>
        </pre>
      ) : imageUrl ? (
        <div className="flex justify-center overflow-x-auto p-3">
          <img
            src={imageUrl}
            alt="Mermaid diagram"
            draggable={false}
            className="block h-auto max-w-full"
          />
        </div>
      ) : (
        <div className="flex h-24 items-center justify-center text-xs text-fg-3">Rendering diagram…</div>
      )}
    </div>
  );
};
