import React, { useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '../../lib/cn';
import { Checkbox } from '../ui/checkbox';
import { MARKDOWN_PROSE_STYLES } from './editorStyles';
import { MermaidBlock } from './MermaidBlock';
import { createRemarkMentions, remarkSoftBreaks, remarkUnwrapEscapedAutolinks } from './remarkPlugins';
import type { MarkdownViewProps } from './types';
import { isAllowedLinkUrl } from './urlPolicy';
import { ViewerImage } from './ViewerImage';

function extractPlainText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return '';
}

function stripCheckboxFromTaskItem(
  children: React.ReactNode,
  paragraphComponent: unknown,
): { checked: boolean; rest: React.ReactNode[] } | null {
  const list = React.Children.toArray(children);
  const stripFromList = (nodes: React.ReactNode[]) => {
    const first = nodes[0];
    if (
      React.isValidElement<{ type?: string; checked?: boolean; defaultChecked?: boolean }>(first) &&
      first.type === 'input' &&
      first.props.type === 'checkbox'
    ) {
      const checked = Boolean(first.props.checked ?? first.props.defaultChecked);
      const rest = nodes.slice(1);
      if (typeof rest[0] === 'string') {
        const trimmed = rest[0].replace(/^ /, '');
        if (trimmed.length === 0) rest.shift();
        else rest[0] = trimmed;
      }
      return { checked, rest };
    }
    return null;
  };

  const direct = stripFromList(list);
  if (direct) return direct;

  const firstIdx = list.findIndex((item) => !(typeof item === 'string' && item.trim() === ''));
  const firstEl = firstIdx >= 0 ? list[firstIdx] : null;
  if (
    React.isValidElement<{ children?: React.ReactNode }>(firstEl) &&
    (firstEl.type === 'p' || firstEl.type === paragraphComponent)
  ) {
    const nested = stripFromList(React.Children.toArray(firstEl.props.children));
    if (nested) {
      const next = [...list];
      next[firstIdx] = React.createElement('p', { key: firstEl.key ?? 'task-p' }, nested.rest);
      return { checked: nested.checked, rest: next };
    }
  }
  return null;
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({
  source,
  images,
  mentions,
  emptyText,
  className,
}) => {
  const remarkPlugins = useMemo(() => {
    const base = [remarkGfm, remarkUnwrapEscapedAutolinks, remarkSoftBreaks];
    if (mentions && mentions.length > 0) {
      return [...base, createRemarkMentions(mentions)];
    }
    return base;
  }, [mentions]);

  const components = useMemo<Components>(() => {
    const ImgRenderer: NonNullable<Components['img']> = ({ src, alt, title }) => {
      if (!src) return null;
      return <ViewerImage src={src} alt={alt} title={title} images={images} />;
    };

    const ParagraphRenderer: NonNullable<Components['p']> = ({ children }) => {
      const items = React.Children.toArray(children);
      const hasImage = items.some((child) => React.isValidElement(child) && child.type === ImgRenderer);
      if (hasImage) {
        return <div className="space-y-2">{children}</div>;
      }
      return <p>{children}</p>;
    };

    return {
      p: ParagraphRenderer,
      // Headings never go above h3 so they fit cleanly inside task/comment side panels.
      h1: ({ children }) => <h3 className="text-base font-semibold leading-snug tracking-tight text-foreground">{children}</h3>,
      h2: ({ children }) => <h4 className="text-[15px] font-semibold leading-snug text-foreground">{children}</h4>,
      h3: ({ children }) => <h5 className="text-sm font-semibold leading-snug text-foreground">{children}</h5>,
      h4: ({ children }) => <h6 className="text-sm font-medium leading-snug text-foreground">{children}</h6>,
      h5: ({ children }) => <h6 className="text-xs font-semibold uppercase tracking-wide text-fg-2">{children}</h6>,
      h6: ({ children }) => <h6 className="text-xs font-medium text-fg-2">{children}</h6>,
      a: ({ href, title, children }) => {
        if (!href || !isAllowedLinkUrl(href)) {
          return <span>{children}</span>;
        }
        return (
          <a
            href={href}
            title={title}
            target="_blank"
            rel="noopener noreferrer"
            className="text-link underline underline-offset-2"
          >
            {children}
          </a>
        );
      },
      img: ImgRenderer,
      ul: ({ className: ulClass, children }) => {
        if (ulClass?.includes('contains-task-list')) {
          return <ul className="!list-none space-y-1 !pl-0">{children}</ul>;
        }
        return <ul>{children}</ul>;
      },
      li: ({ className: liClass, children }) => {
        if (liClass?.includes('task-list-item')) {
          const parsed = stripCheckboxFromTaskItem(children, ParagraphRenderer);
          if (parsed) {
            const label = extractPlainText(parsed.rest).trim() || 'Task item';
            return (
              <li className="flex items-start gap-2">
                <Checkbox
                  checked={parsed.checked}
                  onCheckedChange={() => {}}
                  disabled
                  aria-label={label}
                  className="mt-[3px] disabled:cursor-default disabled:opacity-80"
                />
                <div className="min-w-0 flex-1 space-y-1">{parsed.rest}</div>
              </li>
            );
          }
        }
        return <li>{children}</li>;
      },
      table: ({ children }) => (
        <div role="region" aria-label="Table" tabIndex={0} className="overflow-x-auto [overflow-wrap:normal]">
          <table>{children}</table>
        </div>
      ),
      pre: ({ children }) => {
        const child = React.Children.toArray(children)[0];
        if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
          const codeClass = child.props.className ?? '';
          const raw =
            typeof child.props.children === 'string'
              ? child.props.children
              : Array.isArray(child.props.children)
                ? child.props.children.join('')
                : '';
          const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
          const langMatch = /(?:^|\s)language-([^\s]+)/.exec(codeClass);
          if (langMatch?.[1]?.toLowerCase() === 'mermaid') {
            return <MermaidBlock source={text} />;
          }
          return (
            <pre tabIndex={0}>
              <code>{text}</code>
            </pre>
          );
        }
        return <pre tabIndex={0}>{children}</pre>;
      },
    };
  }, [images]);

  if (!source || source.trim().length === 0) {
    if (!emptyText) return null;
    return <p className={cn('text-sm text-fg-3', className)}>{emptyText}</p>;
  }

  return (
    <div className={cn(MARKDOWN_PROSE_STYLES, className)}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={components}
        // Keep raw URLs intact so our `a` and `img` renderers enforce the allowlist explicitly.
        urlTransform={(url) => url}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
};
