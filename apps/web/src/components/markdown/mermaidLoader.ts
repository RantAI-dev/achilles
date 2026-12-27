// Lazy dynamic loader and serialized renderer for Mermaid diagrams.
// Always initializes Mermaid with securityLevel: 'strict' because task/comment text is untrusted.
import { useEffect, useState } from 'react';

type MermaidApi = typeof import('mermaid').default;

let mermaidPromise: Promise<MermaidApi> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => mod.default ?? (mod as unknown as MermaidApi));
  }
  return mermaidPromise;
}

/** Resets the cached loader promise (used only by tests that swap mocks). */
export function resetMermaidLoaderForTest(): void {
  mermaidPromise = null;
}

function themeConfig(dark: boolean) {
  return dark
    ? {
        theme: 'dark' as const,
        themeVariables: {
          background: '#141414',
          primaryColor: '#1f2630',
          primaryTextColor: '#ededed',
          primaryBorderColor: '#4a9ee0',
          lineColor: '#8a8a8a',
          secondaryColor: '#262626',
          tertiaryColor: '#1a1a1a',
          fontFamily: 'var(--font-sans)',
        },
      }
    : {
        theme: 'base' as const,
        themeVariables: {
          background: '#ffffff',
          primaryColor: '#f1f1f1',
          primaryTextColor: '#111111',
          primaryBorderColor: '#5c5c5c',
          lineColor: '#6b6b6b',
          secondaryColor: '#fafafa',
          tertiaryColor: '#f3f3f2',
          fontFamily: 'var(--font-sans)',
        },
      };
}

/** Renders a Mermaid definition to SVG using dynamic import and `securityLevel: 'strict'`. */
export function renderMermaidSvg(source: string, dark: boolean): Promise<string> {
  const job = renderQueue.then(async () => {
    const mermaid = await loadMermaid();
    const { theme, themeVariables } = themeConfig(dark);
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme,
      themeVariables,
    });
    renderSeq += 1;
    const renderId = `achilles-md-mmd-${renderSeq}`;
    try {
      const result = await mermaid.render(renderId, source);
      return result.svg;
    } finally {
      // Mermaid can leave a temporary container on error in some browser environments.
      if (typeof document !== 'undefined') {
        document.getElementById(`d${renderId}`)?.remove();
      }
    }
  });
  // Keep the queue alive even if one diagram has a syntax error.
  renderQueue = job.catch(() => {});
  return job;
}

/** Observes the app's `.dark` class on `<html>` without coupling to app store context. */
export function useIsDarkMode(): boolean {
  const read = () =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  const [dark, setDark] = useState(read);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    setDark(read());
    const observer = new MutationObserver(() => setDark(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  return dark;
}
