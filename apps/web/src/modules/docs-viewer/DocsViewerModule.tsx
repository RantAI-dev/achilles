import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowLeft,
  BookOpen,
  Cpu,
  FileCode2,
  Layers,
  ListTree,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import requirementsRaw from '../../content/REQUIREMENTS.md?raw';
import archRaw from '../../content/ARCHITECTURE.md?raw';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { MermaidDiagram } from './MermaidDiagram';

interface TocItem {
  id: string;
  level: 2 | 3;
  text: string;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

function extractToc(markdown: string): TocItem[] {
  const lines = markdown.split('\n');
  const items: TocItem[] = [];
  let inCode = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m2 = line.match(/^##\s+(.+)$/);
    if (m2) {
      const clean = m2[1].replace(/[`*]/g, '').trim();
      items.push({ id: slugify(clean), level: 2, text: clean });
      continue;
    }
    const m3 = line.match(/^###\s+(.+)$/);
    if (m3) {
      const clean = m3[1].replace(/[`*]/g, '').trim();
      items.push({ id: slugify(clean), level: 3, text: clean });
    }
  }
  return items;
}

export const DocsViewerModule: React.FC = () => {
  const { docsTab, setDocsTab, setAppMode, docsScrollQuery, clearDocsScrollQuery } = useAchilles();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [activeHeading, setActiveHeading] = useState<string>('');

  const content = docsTab === 'requirements' ? requirementsRaw : archRaw;
  const toc = useMemo(() => extractToc(content), [content]);

  useEffect(() => {
    if (toc.length > 0) {
      setActiveHeading(toc[0].id);
    }
    scrollContainerRef.current?.scrollTo({ top: 0 });
  }, [docsTab, toc]);

  // Deep link scroll support (e.g. jumping from Mail to Section 4.10)
  useEffect(() => {
    if (!docsScrollQuery) return;
    const match = toc.find((item) => item.text.toLowerCase().includes(docsScrollQuery.toLowerCase()));
    if (match) {
      setTimeout(() => {
        const el = document.getElementById(match.id);
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActiveHeading(match.id);
      }, 80);
    }
    clearDocsScrollQuery();
  }, [docsScrollQuery, toc, clearDocsScrollQuery]);

  const scrollToHeading = (id: string) => {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveHeading(id);
    }
  };

  const highlights =
    docsTab === 'requirements'
      ? [
          {
            icon: Layers,
            label: 'Unified Suite',
            value: 'Unified Workspace Hub',
            sub: 'Drive, Wiki, Docs, Sheets, Slides, Forms & Base',
          },
          {
            icon: Sparkles,
            label: 'Built-in AI',
            value: 'Permission-Aware Copilot',
            sub: 'Scoped Search, Traceable Citations & HITL Actions',
          },
          {
            icon: Cpu,
            label: 'Execution Plan',
            value: 'Wave 1 → Wave 5',
            sub: 'Dogfooding → Enterprise Self-Host → Rust Mail',
          },
          {
            icon: ShieldCheck,
            label: 'Clean-Room ATM',
            value: 'MIT / Apache-2.0 Core',
            sub: 'Zero AGPL contamination or LibreOffice sidecars',
          },
        ]
      : [
          {
            icon: Cpu,
            label: 'Backend Core',
            value: 'Rust Modular Monolith',
            sub: 'Axum, Tokio, SQLx, Real-Time Sync & Hybrid Search',
          },
          {
            icon: Layers,
            label: 'Sheets Engine',
            value: 'Rust + WebAssembly Calc',
            sub: '100% identical formula calc in browser & server',
          },
          {
            icon: ShieldCheck,
            label: 'Security & ACL',
            value: 'Relationship ACL + RLS',
            sub: 'PostgreSQL permission tuples + zero-leak AI context',
          },
          {
            icon: FileCode2,
            label: 'Deployment',
            value: 'Cloud-First, Self-Host',
            sub: '1-Node Rust Binary → Multi-Node K8s Cluster',
          },
        ];

  return (
    <div className="flex-1 flex overflow-hidden bg-muted/25">
      {/* Sticky Table of Contents Sidebar */}
      <aside className="hidden lg:flex w-72 shrink-0 border-r border-border bg-sidebar flex-col overflow-hidden">
        <div className="p-4 border-b border-border space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-sidebar-foreground">
              <ListTree className="h-4 w-4 text-primary" />
              Specification Index
            </span>
            <span className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground">
              ID · v1.3
            </span>
          </div>

          {/* Document Switcher */}
          <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-muted/60 p-1">
            <button
              onClick={() => setDocsTab('requirements')}
              className={`rounded-sm py-1.5 text-xs font-semibold transition-[background-color,color] duration-150 cursor-pointer ${
                docsTab === 'requirements'
                  ? 'bg-card text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              REQUIREMENTS
            </button>
            <button
              onClick={() => setDocsTab('architecture')}
              className={`rounded-sm py-1.5 text-xs font-semibold transition-[background-color,color] duration-150 cursor-pointer ${
                docsTab === 'architecture'
                  ? 'bg-card text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              ARCHITECTURE
            </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto p-3 space-y-0.5">
          {toc.map((item) => {
            const active = activeHeading === item.id;
            return (
              <button
                key={item.id}
                onClick={() => scrollToHeading(item.id)}
                className={`w-full text-left rounded-md py-1.5 pr-2 text-xs transition-colors duration-150 cursor-pointer truncate ${
                  item.level === 3 ? 'pl-5 text-[11px]' : 'pl-2.5 font-medium'
                } ${
                  active
                    ? 'bg-primary/10 text-primary font-semibold'
                    : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                }`}
                title={item.text}
              >
                {item.text}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-border">
          <Button
            variant="outline"
            size="md"
            onClick={() => setAppMode('prototype')}
            className="w-full"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Live Prototype
          </Button>
        </div>
      </aside>

      {/* Main Document Content */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
        <div className="max-w-5xl mx-auto px-4 sm:px-8 py-6 space-y-6">
          {/* Document Switcher + Source Banner */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-md border border-border bg-card p-0.5 shadow-2xs">
                <button
                  onClick={() => setDocsTab('requirements')}
                  className={`inline-flex items-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-semibold transition-colors duration-150 cursor-pointer ${
                    docsTab === 'requirements'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
                  }`}
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  Product Requirements (REQUIREMENTS.md)
                </button>
                <button
                  onClick={() => setDocsTab('architecture')}
                  className={`inline-flex items-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-semibold transition-colors duration-150 cursor-pointer ${
                    docsTab === 'architecture'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
                  }`}
                >
                  <Cpu className="h-3.5 w-3.5" />
                  System Architecture (ARCHITECTURE.md)
                </button>
              </div>
            </div>

            <span className="text-[11px] font-mono text-muted-foreground">
              Source: docs/{docsTab === 'requirements' ? 'REQUIREMENTS.md' : 'ARCHITECTURE.md'}
            </span>
          </div>

          {/* Executive Highlight Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {highlights.map(({ icon: Icon, label, value, sub }) => (
              <div
                key={label}
                className="rounded-lg border border-border bg-card p-4 shadow-2xs"
              >
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-primary">
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                </div>
                <p className="mt-1.5 text-sm font-bold tracking-[-0.015em] text-foreground">{value}</p>
                <p className="mt-1 text-[11px] text-muted-foreground leading-snug">{sub}</p>
              </div>
            ))}
          </div>

          {/* Rendered Markdown Paper */}
          <article className="achilles-prose rounded-lg border border-border bg-card px-6 sm:px-10 py-8 shadow-2xs text-sm text-foreground/90">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                h1: ({ children }) => (
                  <h1 className="text-foreground">{children}</h1>
                ),
                h2: ({ children }) => {
                  const id = slugify(extractText(children));
                  return (
                    <h2 id={id} className="text-foreground">
                      {children}
                    </h2>
                  );
                },
                h3: ({ children }) => {
                  const id = slugify(extractText(children));
                  return (
                    <h3 id={id} className="text-foreground">
                      {children}
                    </h3>
                  );
                },
                table: ({ children }) => (
                  <div className="my-5 overflow-x-auto rounded-lg border border-border">
                    <table className="w-full border-collapse text-left text-xs">{children}</table>
                  </div>
                ),
                thead: ({ children }) => (
                  <thead className="bg-muted/50 text-muted-foreground border-b border-border">
                    {children}
                  </thead>
                ),
                th: ({ children }) => (
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">{children}</th>
                ),
                td: ({ children }) => (
                  <td className="px-3.5 py-2.5 align-top border-t border-border leading-relaxed">
                    {children}
                  </td>
                ),
                code: ({ className, children, ...props }) => {
                  const langMatch = /language-(\w+)/.exec(className || '');
                  const raw = String(children).replace(/\n$/, '');
                  if (langMatch?.[1] === 'mermaid') {
                    return <MermaidDiagram chart={raw} />;
                  }
                  const isBlock = Boolean(langMatch) || raw.includes('\n');
                  if (isBlock) {
                    return (
                      <pre className="my-4 overflow-x-auto rounded-lg border border-border bg-zinc-950 text-zinc-100 p-4 text-xs leading-relaxed">
                        <code className="font-mono" {...props}>
                          {raw}
                        </code>
                      </pre>
                    );
                  }
                  return (
                    <code
                      className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-primary"
                      {...props}
                    >
                      {children}
                    </code>
                  );
                },
                pre: ({ children }) => <>{children}</>,
              }}
            >
              {content}
            </ReactMarkdown>
          </article>
        </div>
      </div>
    </div>
  );
};
