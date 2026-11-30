import React, { useEffect, useId, useState } from 'react';
import mermaid from 'mermaid';
import { useAchilles } from '../../store/AchillesContext';

interface MermaidDiagramProps {
  chart: string;
}

export const MermaidDiagram: React.FC<MermaidDiagramProps> = ({ chart }) => {
  const { darkMode } = useAchilles();
  const uid = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'loose',
      theme: darkMode ? 'dark' : 'base',
      themeVariables: darkMode
        ? {
            background: '#171b21',
            primaryColor: '#1f2630',
            primaryTextColor: '#f4f7fa',
            primaryBorderColor: '#3b82f6',
            lineColor: '#718096',
            secondaryColor: '#232038',
            tertiaryColor: '#171b21',
            fontFamily: 'Inter, sans-serif',
          }
        : {
            background: '#ffffff',
            primaryColor: '#f0f7ff',
            primaryTextColor: '#14171a',
            primaryBorderColor: '#0284c7',
            lineColor: '#64748b',
            secondaryColor: '#f5f3ff',
            tertiaryColor: '#f8fafc',
            fontFamily: 'Inter, sans-serif',
          },
    });

    const renderId = `achilles-mmd-${uid}-${darkMode ? 'd' : 'l'}-${Date.now()}`;
    mermaid
      .render(renderId, chart)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Diagram render error');
        }
      });

    return () => {
      active = false;
    };
  }, [chart, darkMode, uid]);

  if (error) {
    return (
      <div className="my-5 rounded-lg border border-amber-500/25 bg-amber-500/10 p-4 text-xs">
        <p className="font-semibold text-amber-800 dark:text-amber-300 mb-2">Mermaid Diagram Source</p>
        <pre className="overflow-x-auto font-mono text-[11px] text-foreground">{chart}</pre>
      </div>
    );
  }

  return (
    <div className="my-6 rounded-lg border border-border bg-card p-4 sm:p-5 shadow-2xs overflow-x-auto">
      <div className="flex items-center justify-between mb-3 pb-2 border-b border-border">
        <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-primary">
          Live Mermaid Architecture Diagram
        </span>
        <span className="text-[10px] text-muted-foreground">{darkMode ? 'Dark Theme' : 'Light Theme'}</span>
      </div>
      <div
        className="flex justify-center min-w-[540px] [&_svg]:max-w-full [&_svg]:h-auto"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  );
};
