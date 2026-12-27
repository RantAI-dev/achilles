import React, { useEffect, useState } from 'react';
import { cn } from '../../lib/cn';
import { useNearViewport } from '../../lib/useNearViewport';
import { renderMermaidSvg, useIsDarkMode } from './mermaidLoader';

interface MermaidBlockProps {
  source: string;
  /** Compact mode used for live preview beneath a mermaid code block in the editor. */
  compact?: boolean;
  className?: string;
}

export const MermaidBlock: React.FC<MermaidBlockProps> = ({ source, compact = false, className }) => {
  const { ref, near } = useNearViewport<HTMLDivElement>('200px');
  const dark = useIsDarkMode();
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const trimmed = source.trim();

  useEffect(() => {
    if (!near || !trimmed) {
      setSvg(null);
      setFailed(false);
      return;
    }
    let cancelled = false;
    renderMermaidSvg(trimmed, dark)
      .then((rendered) => {
        if (cancelled) return;
        setSvg(rendered);
        setFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        setSvg(null);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [near, trimmed, dark]);

  if (!trimmed) {
    return compact ? null : (
      <pre className={cn('overflow-x-auto rounded-md border border-border bg-muted/50 p-3 font-mono text-xs', className)}>
        <code>{source}</code>
      </pre>
    );
  }

  if (failed) {
    return (
      <div className={cn('rounded-md border border-border bg-muted/30', className)}>
        <p role="status" className="border-b border-border px-3 py-1.5 text-xs text-destructive">
          Diagram could not be rendered due to a syntax error.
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
        {svg ? (
          <div
            data-mermaid-svg=""
            className="flex justify-center [&_svg]:h-auto [&_svg]:max-w-full"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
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
      ) : svg ? (
        <div
          data-mermaid-svg=""
          className="flex justify-center overflow-x-auto p-3 [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="flex h-24 items-center justify-center text-xs text-fg-3">Rendering diagram…</div>
      )}
    </div>
  );
};
