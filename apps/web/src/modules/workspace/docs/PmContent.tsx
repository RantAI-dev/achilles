// The codec's checked ProseMirror JSON drawn with React, one case per node and mark of
// crates/achilles-doc-codec/doc-schema.v1.json. The codec has already applied the link, image and
// table rules, so nothing is judged again here.
import React from 'react';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import type { PmNode } from '../../../lib/docCodec';
import { PreviewImage } from './PreviewImage';

type Mark = NonNullable<PmNode['marks']>[number];

const MARK_TAGS: Record<string, 'strong' | 'em' | 's' | 'u' | 'code'> = {
  bold: 'strong',
  italic: 'em',
  strike: 's',
  underline: 'u',
  code: 'code',
};

/** By the document's own level; the element is two levels down, under the panel's headings. */
const HEADING_STYLE = [
  'text-xl font-bold',
  'text-lg font-semibold',
  'text-base font-semibold',
  'text-sm font-semibold',
  'text-sm font-semibold',
  'text-sm font-semibold text-muted-foreground',
];

const text = (value: unknown) => (typeof value === 'string' ? value : null);
const number = (value: unknown) => (typeof value === 'number' ? value : null);
const linkOf = (node: PmNode) => node.marks?.find((mark) => mark.type === 'link');

function plainText(node: PmNode): string {
  if (node.type === 'mention') return `@${text(node.attrs?.label) ?? ''}`;
  return node.text ?? (node.content ?? []).map(plainText).join('');
}

/** A text node inside its marks, except the link, which spans its neighbours too. */
function marked(node: PmNode): React.ReactNode {
  return (node.marks ?? []).reduceRight<React.ReactNode>((inner, mark: Mark) => {
    const Tag = MARK_TAGS[mark.type];
    if (!Tag) return inner;
    return <Tag className={Tag === 'code' ? 'rounded bg-muted px-1 font-mono text-[0.9em]' : undefined}>{inner}</Tag>;
  }, node.text);
}

function inline(node: PmNode, key: number): React.ReactNode {
  if (node.type === 'hardBreak') return <br key={key} />;
  if (node.type === 'mention') {
    return (
      <span key={key} className="rounded bg-mention px-0.5 font-medium">
        @{text(node.attrs?.label) ?? 'Unknown person'}
      </span>
    );
  }
  return <React.Fragment key={key}>{marked(node)}</React.Fragment>;
}

/** Inline nodes, with one anchor for each stretch that shares a link. */
function inlines(nodes: PmNode[]): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  for (let start = 0; start < nodes.length; ) {
    const link = linkOf(nodes[start]);
    const href = text(link?.attrs?.href);
    if (!href) {
      out.push(inline(nodes[start], start));
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < nodes.length && linkOf(nodes[end])?.attrs?.href === href) end += 1;
    out.push(
      <a
        key={start}
        href={href}
        title={text(link?.attrs?.title) ?? undefined}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="text-link underline underline-offset-2"
      >
        {nodes.slice(start, end).map(inline)}
      </a>,
    );
    start = end;
  }
  return out;
}

function cell(node: PmNode, key: number, assetId: string): React.ReactNode {
  const Tag = node.type === 'tableHeader' ? 'th' : 'td';
  const align = text(node.attrs?.align) as 'left' | 'center' | 'right' | null;
  const widths = Array.isArray(node.attrs?.colwidth) ? (node.attrs.colwidth as number[]) : [];
  const width = widths.reduce((sum, value) => sum + value, 0);
  return (
    <Tag
      key={key}
      colSpan={number(node.attrs?.colspan) ?? 1}
      rowSpan={number(node.attrs?.rowspan) ?? 1}
      className={cn('border border-border px-2 py-1.5 text-left align-top', Tag === 'th' ? 'bg-muted/60 font-semibold' : 'font-normal')}
      style={align ? { textAlign: align } : undefined}
    >
      {/* A cell ignores min-width, so the box inside it holds the column open. */}
      <div className="space-y-2" style={{ minWidth: width > 0 ? width : '6rem' }}>
        {blocks(node.content ?? [], assetId)}
      </div>
    </Tag>
  );
}

function block(node: PmNode, key: number, assetId: string): React.ReactNode {
  const content = node.content ?? [];
  switch (node.type) {
    case 'paragraph':
      return <p key={key}>{content.length > 0 ? inlines(content) : <br />}</p>;
    case 'heading': {
      const level = number(node.attrs?.level) ?? 1;
      const Tag = `h${Math.min(level + 2, 6)}` as 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Tag key={key} className={HEADING_STYLE[level - 1]}>
          {inlines(content)}
        </Tag>
      );
    }
    case 'blockquote':
      return (
        <blockquote key={key} className="space-y-2 border-l-2 border-border pl-3 text-muted-foreground">
          {blocks(content, assetId)}
        </blockquote>
      );
    case 'bulletList':
      return (
        <ul key={key} className="list-disc space-y-1 pl-5">
          {blocks(content, assetId)}
        </ul>
      );
    case 'orderedList':
      return (
        <ol
          key={key}
          start={number(node.attrs?.start) ?? 1}
          type={(text(node.attrs?.type) as '1' | 'a' | 'A' | 'i' | 'I' | null) ?? undefined}
          className="list-decimal space-y-1 pl-5"
        >
          {blocks(content, assetId)}
        </ol>
      );
    case 'listItem':
      return (
        <li key={key}>
          <div className="space-y-1">{blocks(content, assetId)}</div>
        </li>
      );
    case 'taskList':
      return (
        <ul key={key} className="space-y-1">
          {blocks(content, assetId)}
        </ul>
      );
    case 'taskItem':
      return (
        <li key={key} className="flex items-start gap-2">
          <Checkbox
            checked={node.attrs?.checked === true}
            onCheckedChange={() => {}}
            disabled
            aria-label={(content[0] && plainText(content[0]).trim()) || 'Task'}
            className="mt-[3px] disabled:cursor-default"
          />
          <div className="min-w-0 flex-1 space-y-1">{blocks(content, assetId)}</div>
        </li>
      );
    case 'codeBlock':
      return (
        <pre
          key={key}
          tabIndex={0}
          className="overflow-x-auto rounded-md border border-border bg-muted/50 p-3 font-mono text-xs"
        >
          <code>{content.map((child) => child.text).join('')}</code>
        </pre>
      );
    case 'horizontalRule':
      return <hr key={key} className="border-border" />;
    case 'table':
      return (
        <div key={key} role="region" aria-label="Table" tabIndex={0} className="overflow-x-auto [overflow-wrap:normal]">
          <table className="min-w-full border-collapse">
            <tbody>
              {content.map((row, rowIndex) => (
                <tr key={rowIndex}>{(row.content ?? []).map((child, i) => cell(child, i, assetId))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'image':
      return (
        <PreviewImage
          key={key}
          assetId={assetId}
          src={text(node.attrs?.src) ?? ''}
          alt={text(node.attrs?.alt)}
          title={text(node.attrs?.title)}
          width={number(node.attrs?.width)}
          height={number(node.attrs?.height)}
        />
      );
    default:
      return <React.Fragment key={key}>{inlines([node])}</React.Fragment>;
  }
}

export function blocks(nodes: PmNode[], assetId: string): React.ReactNode[] {
  return nodes.map((node, index) => block(node, index, assetId));
}
