// Hand-written ProseMirror document -> Markdown serializer.
// Untouched top-level blocks reuse their exact original Markdown source slices (and original
// inter-block blank lines) via `blockSource.ts`; edited or new blocks go through the serializer.
import type { Mark, Node as PmNode } from '@tiptap/pm/model';
import { getBlockRawMarkdown, getBlockSource, type BlockSourceSpan } from './blockSource';

const MARK_ORDER: Record<string, number> = {
  link: 0,
  strike: 1,
  bold: 2,
  italic: 3,
  code: 4,
};

interface InlineContext {
  inTableCell: boolean;
  inLink: boolean;
  inHeading: boolean;
}

/** Escapes Markdown-significant characters in plain text so it round-trips as text. */
function escapePlainText(text: string, ctx: InlineContext): string {
  // Always escape backslash and unambiguous inline Markdown punctuation (including `@` and `|`).
  let out = text.replace(/([\\`*_~[\]<>|@])/g, '\\$1');
  // Escape `!` before `[` (which is now `\[`) so `![alt](url)` stays text while `Hello!` stays readable.
  out = out.replace(/!(?=\\\[)/g, '\\!');
  // Escape HTML entities (`&nbsp;`, `&#64;`, `&amp;`) so literal entity text stays text.
  out = out.replace(/&(?=(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);)/g, '\\&');
  // Prevent GFM autolink literals for plain URLs when not inside an actual link mark.
  if (!ctx.inLink) {
    out = out.replace(/(https?):\/\//gi, '$1\\://');
    out = out.replace(/\b(www)\./gi, '$1\\.');
  }
  return out;
}

/** Escapes line-start Markdown block triggers (headings, lists, rules, indentation) and trailing spaces. */
function escapeLineEdges(line: string, isHeading: boolean): string {
  let out = line;
  // Preserve leading spaces/tabs and prevent 4-space indented code blocks.
  if (out.startsWith(' ')) {
    out = `&#32;${out.slice(1)}`;
  } else if (out.startsWith('\t')) {
    out = `&#9;${out.slice(1)}`;
  } else {
    // Heading prefix `#`, ordered list `1. ` / `1) `, unordered list / hr `-`, `+`, `=`.
    out = out.replace(/^(\s{0,3})(#)/, '$1\\$2');
    out = out.replace(/^(\s{0,3}\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
    out = out.replace(/^(\s{0,3})([-+=])(?=\s|[-+=]|$)/, '$1\\$2');
  }
  if (isHeading) {
    // CommonMark strips trailing `#` preceded by whitespace on ATX headings.
    out = out.replace(/(^|\s)(#+)$/, (_, space: string, hashes: string) => `${space}\\${hashes}`);
  }
  // Preserve trailing spaces (CommonMark trims line-end spaces and turns 2+ spaces into a hard break).
  if (out.endsWith(' ')) {
    out = `${out.slice(0, -1)}&#32;`;
  }
  return out;
}

/** Formats an inline code span using a backtick fence longer than any run inside `text`. */
function serializeCodeSpan(text: string, inTableCell: boolean): string {
  // In GFM tables, cell pipe splitting runs before inline code spans and splits on any `|`
  // preceded by an EVEN number of backslashes. Ensure every `|` in a table cell is preceded by an
  // ODD number of backslashes so `a|b` -> `a\|b` and `a\|b` -> `a\\\|b` (never breaking the table).
  const body = inTableCell
    ? text.replace(/(\\*)\|/g, (_m, backslashes: string) =>
        backslashes.length % 2 === 0 ? `${backslashes}\\|` : `${backslashes}\\\\|`,
      )
    : text;
  let longest = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const fence = '`'.repeat(longest + 1);
  const needsPadding =
    body.startsWith('`') ||
    body.endsWith('`') ||
    (body.startsWith(' ') && body.endsWith(' ') && body.trim().length > 0);
  return needsPadding ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
}

/** Wraps inner Markdown with flanking-safe delimiters (`**`, `*`, `~~`). */
function wrapDelimiter(inner: string, delim: string): string {
  if (!inner) return '';
  let content = inner;
  // CommonMark forbids raw whitespace immediately inside flanking emphasis/strikethrough delimiters.
  if (content.startsWith(' ')) content = `&#32;${content.slice(1)}`;
  if (content.endsWith(' ')) content = `${content.slice(0, -1)}&#32;`;
  return `${delim}${content}${delim}`;
}

function escapeLinkDestination(url: string): string {
  if (/[\s()<>]/.test(url)) {
    return `<${url.replace(/([<>\\])/g, '\\$1')}>`;
  }
  return url;
}

function escapeTitle(title: string): string {
  return title.replace(/([\\"])/g, '\\$1');
}

function sortMarks(marks: readonly Mark[]): Mark[] {
  return [...marks].sort((a, b) => (MARK_ORDER[a.type.name] ?? 99) - (MARK_ORDER[b.type.name] ?? 99));
}

function sameMark(a: Mark, b: Mark): boolean {
  return a.eq(b);
}

/**
 * Groups consecutive inline children (text, hardBreak, rawInline) that share the same outermost
 * mark so `[H<sub>2</sub>O](url)` stays one link and `**[docs][ref]**` keeps its bold mark.
 */
function serializeMarkedChildren(
  nodes: readonly PmNode[],
  alreadyOpen: readonly Mark[],
  ctx: InlineContext,
): string {
  const remaining = (node: PmNode): Mark[] => {
    const sorted = sortMarks(node.marks);
    return sorted.filter((m) => !alreadyOpen.some((open) => sameMark(open, m)));
  };

  let out = '';
  let i = 0;
  while (i < nodes.length) {
    const node = nodes[i];
    const rem = remaining(node);
    if (rem.length === 0) {
      if (node.type.name === 'rawInline') {
        out += String(node.attrs.raw ?? '');
      } else if (node.type.name === 'hardBreak') {
        out += ctx.inTableCell ? '<br>' : '\\\n';
      } else {
        out += escapePlainText(node.text ?? '', ctx);
      }
      i += 1;
      continue;
    }

    const head = rem[0];
    let end = i + 1;
    // Extend group while subsequent inline nodes (including rawInline and marked hardBreaks) share `head`.
    while (end < nodes.length) {
      const nextHead = remaining(nodes[end])[0];
      if (nextHead && sameMark(nextHead, head)) {
        end += 1;
      } else {
        break;
      }
    }

    // For emphasis/strong/strike, CommonMark forbids a newline immediately inside opening or closing
    // delimiters (`**\\\na**` or `**a\\\n**`). Emit edge hardBreaks outside the delimiter.
    if (head.type.name === 'bold' || head.type.name === 'italic' || head.type.name === 'strike') {
      while (i < end && nodes[i].type.name === 'hardBreak') {
        out += ctx.inTableCell ? '<br>' : '\\\n';
        i += 1;
      }
      let trimEnd = end;
      while (trimEnd > i && nodes[trimEnd - 1].type.name === 'hardBreak') {
        trimEnd -= 1;
      }
      if (i < trimEnd) {
        const group = nodes.slice(i, trimEnd);
        const nextOpen = [...alreadyOpen, head];
        const inner = serializeMarkedChildren(group, nextOpen, ctx);
        out += wrapOuterMark(head, inner);
      }
      for (let k = trimEnd; k < end; k += 1) {
        out += ctx.inTableCell ? '<br>' : '\\\n';
      }
      i = end;
      continue;
    }

    const group = nodes.slice(i, end);
    if (head.type.name === 'code') {
      const raw = group
        .map((n) => (n.type.name === 'hardBreak' ? ' ' : n.type.name === 'rawInline' ? String(n.attrs.raw ?? '') : (n.text ?? '')))
        .join('');
      out += serializeCodeSpan(raw, ctx.inTableCell);
    } else {
      const nextOpen = [...alreadyOpen, head];
      const nextCtx = head.type.name === 'link' ? { ...ctx, inLink: true } : ctx;
      const inner = serializeMarkedChildren(group, nextOpen, nextCtx);
      out += wrapOuterMark(head, inner);
    }
    i = end;
  }
  return out;
}

function wrapOuterMark(mark: Mark, inner: string): string {
  switch (mark.type.name) {
    case 'bold':
      return wrapDelimiter(inner, '**');
    case 'italic':
      return wrapDelimiter(inner, '*');
    case 'strike':
      return wrapDelimiter(inner, '~~');
    case 'link': {
      const href = String(mark.attrs.href ?? '');
      const title =
        typeof mark.attrs.title === 'string' && mark.attrs.title ? ` "${escapeTitle(mark.attrs.title)}"` : '';
      return `[${inner}](${escapeLinkDestination(href)}${title})`;
    }
    default:
      return inner;
  }
}

function serializeInlineContent(parent: PmNode, ctx: InlineContext): string {
  if (parent.childCount === 0) return '';
  const children: PmNode[] = [];
  parent.forEach((child) => children.push(child));
  // Markdown has no line break at the end of a block: it would show as a literal backslash.
  while (children.at(-1)?.type.name === 'hardBreak') children.pop();
  const raw = serializeMarkedChildren(children, [], ctx);
  if (ctx.inTableCell) return raw;
  // Escape line-start Markdown block triggers on EVERY visual line (including lines after a
  // hard break inside bold/italic/strike so `**a\\\n# x**` never turns into a heading).
  return raw
    .split('\\\n')
    .map((line, idx) => escapeLineEdges(line, ctx.inHeading && idx === 0))
    .join('\\\n');
}

function serializeCodeBlock(node: PmNode): string {
  const lang = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
  const content = node.textContent;
  let longest = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const fence = '`'.repeat(longest + 1);
  if (content.length === 0) {
    return `${fence}${lang}\n${fence}`;
  }
  return `${fence}${lang}\n${content}\n${fence}`;
}

function serializeImage(node: PmNode): string {
  const src = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '').replace(/([\\[\]])/g, '\\$1');
  const title =
    typeof node.attrs.title === 'string' && node.attrs.title ? ` "${escapeTitle(node.attrs.title)}"` : '';
  return `![${alt}](${escapeLinkDestination(src)}${title})`;
}

function indentContinuation(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line, index) => (index === 0 ? line : line.length === 0 ? '' : `${prefix}${line}`))
    .join('\n');
}

function serializeListItemBlocks(item: PmNode, marker: string, indent: string): string {
  // Reuse `serializeBlockChildren` so consecutive lists inside a list item alternate markers
  // instead of merging into one list.
  const body = serializeBlockChildren(item, false);
  return `${marker}${indentContinuation(body, indent)}`;
}

function serializeTable(node: PmNode): string {
  const rows: { cells: string[]; aligns: (string | null)[] }[] = [];
  node.forEach((row) => {
    const cells: string[] = [];
    const aligns: (string | null)[] = [];
    row.forEach((cell) => {
      const para = cell.firstChild;
      const text = para
        ? serializeInlineContent(para, { inTableCell: true, inLink: false, inHeading: false })
        : '';
      cells.push(text.replace(/\n/g, ' '));
      aligns.push((cell.attrs.align as string | null) ?? null);
    });
    rows.push({ cells, aligns });
  });
  if (rows.length === 0) return '';

  const colCount = Math.max(...rows.map((r) => r.cells.length));
  const pad = (cells: string[]) => {
    const copy = [...cells];
    while (copy.length < colCount) copy.push('');
    return `| ${copy.join(' | ')} |`;
  };
  const header = rows[0];
  const sepCells = Array.from({ length: colCount }, (_, i) => {
    const align = header.aligns[i];
    if (align === 'left') return ':---';
    if (align === 'center') return ':---:';
    if (align === 'right') return '---:';
    return '---';
  });
  const lines = [pad(header.cells), `| ${sepCells.join(' | ')} |`, ...rows.slice(1).map((r) => pad(r.cells))];
  return lines.join('\n');
}

function serializeBlock(
  node: PmNode,
  prevSibling: PmNode | null,
  isSoleDocChild: boolean,
  listDelimiterIndex = 0,
): string {
  switch (node.type.name) {
    case 'paragraph': {
      if (node.childCount === 0) {
        return isSoleDocChild ? '' : '&nbsp;';
      }
      return serializeInlineContent(node, { inTableCell: false, inLink: false, inHeading: false });
    }
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
      const hashes = '#'.repeat(level);
      if (node.childCount === 0) return `${hashes} &nbsp;`;
      const text = serializeInlineContent(node, { inTableCell: false, inLink: false, inHeading: true });
      return `${hashes} ${text}`;
    }
    case 'blockquote': {
      const inner = serializeBlockChildren(node, false);
      return inner
        .split('\n')
        .map((line) => (line.length === 0 ? '>' : `> ${line}`))
        .join('\n');
    }
    case 'bulletList': {
      const prevIsUnordered = prevSibling?.type.name === 'bulletList' || prevSibling?.type.name === 'taskList';
      const bullet = prevIsUnordered && listDelimiterIndex % 2 === 1 ? '*' : '-';
      const items: string[] = [];
      node.forEach((item) => items.push(serializeListItemBlocks(item, `${bullet} `, '  ')));
      return items.join('\n');
    }
    case 'taskList': {
      const prevIsUnordered = prevSibling?.type.name === 'bulletList' || prevSibling?.type.name === 'taskList';
      const bullet = prevIsUnordered ? (listDelimiterIndex % 2 === 1 ? '*' : '+') : '-';
      const items: string[] = [];
      node.forEach((item) => {
        const mark = item.attrs.checked ? '[x]' : '[ ]';
        items.push(serializeListItemBlocks(item, `${bullet} ${mark} `, '  '));
      });
      return items.join('\n');
    }
    case 'orderedList': {
      const start = Math.max(1, Number(node.attrs.start) || 1);
      const sep = prevSibling?.type.name === 'orderedList' && listDelimiterIndex % 2 === 1 ? ')' : '.';
      const items: string[] = [];
      node.forEach((item, _offset, index) => {
        const marker = `${start + index}${sep} `;
        items.push(serializeListItemBlocks(item, marker, ' '.repeat(marker.length)));
      });
      return items.join('\n');
    }
    case 'codeBlock':
      return serializeCodeBlock(node);
    case 'horizontalRule':
      return '---';
    case 'rawBlock':
      return String(node.attrs.raw ?? '');
    case 'image':
      return serializeImage(node);
    case 'table':
      return serializeTable(node);
    default:
      return node.textContent;
  }
}

function originalGapBetween(prevSpan: BlockSourceSpan | undefined, nextSpan: BlockSourceSpan | undefined): string {
  if (
    prevSpan &&
    nextSpan &&
    prevSpan.source === nextSpan.source &&
    prevSpan.index + 1 === nextSpan.index &&
    prevSpan.end <= nextSpan.start
  ) {
    return prevSpan.source.slice(prevSpan.end, nextSpan.start);
  }
  return '\n\n';
}

function serializeBlockChildren(parent: PmNode, isRootDoc: boolean): string {
  const isSoleDocChild = isRootDoc && parent.childCount === 1;
  let out = '';
  let runIndex = 0;
  let prevSpan: BlockSourceSpan | undefined;

  parent.forEach((child, _offset, index) => {
    const prev = index > 0 ? parent.child(index - 1) : null;
    if (
      (prev &&
        (prev.type.name === 'bulletList' || prev.type.name === 'taskList') &&
        (child.type.name === 'bulletList' || child.type.name === 'taskList')) ||
      (prev?.type.name === 'orderedList' && child.type.name === 'orderedList')
    ) {
      runIndex += 1;
    } else {
      runIndex = 0;
    }

    const span = isRootDoc ? getBlockSource(child) : undefined;
    const raw = isRootDoc ? getBlockRawMarkdown(child) : undefined;
    const text = raw !== undefined ? raw : serializeBlock(child, prev, isSoleDocChild, runIndex);

    if (index > 0) {
      out += isRootDoc ? originalGapBetween(prevSpan, span) : '\n\n';
    }
    out += text;
    prevSpan = span;
  });

  return out;
}

/** Serializes a ProseMirror document to clean, round-trip-safe Markdown. */
export function serializeDocToMarkdown(doc: PmNode): string {
  return serializeBlockChildren(doc, true);
}
