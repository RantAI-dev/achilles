// Pure-TypeScript remark plugins operating on the mdast tree passed by react-markdown.
// Zero transitive package imports (no mdast-util-* or unist-util-*).
import type { MarkdownMention } from './types';
import { isBlobImageSrc } from './urlPolicy';

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdastNode[];
  data?: Record<string, unknown>;
}

const SKIP_BREAKS = new Set(['code', 'inlineCode', 'rawBlock', 'rawInline']);
const SKIP_MENTIONS = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'html',
  'rawBlock',
  'rawInline',
]);
const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'listItem']);
const BR_TAG_RE = /^<br\s*\/?>$/i;

function sliceSource(node: MdastNode, rawDoc: string): string {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start === 'number' && typeof end === 'number' && start >= 0 && end >= start && end <= rawDoc.length) {
    return rawDoc.slice(start, end);
  }
  return node.value ?? '';
}

/**
 * Editor-only remark plugin that preserves unsupported Markdown syntax (raw HTML blocks/inlines,
 * footnotes, reference definitions, and non-blob images) word for word in read-only raw nodes so
 * opening and editing a document never silently drops or rewrites them. `<br>` becomes a hard break.
 */
export function remarkPreserveUnsupported() {
  return (tree: MdastNode, file?: { value?: unknown }) => {
    const rawDoc = typeof file?.value === 'string' ? file.value : String(file?.value ?? '');

    const makeRawBlock = (raw: string): MdastNode => ({
      type: 'rawBlock',
      data: {
        hName: 'div',
        hProperties: { 'data-md-raw-block': '', 'data-raw': raw },
      },
    });

    const makeRawInline = (raw: string): MdastNode => ({
      type: 'rawInline',
      data: {
        hName: 'span',
        hProperties: { 'data-md-raw-inline': '', 'data-raw': raw },
      },
    });

    const walk = (node: MdastNode) => {
      if (!node.children || node.children.length === 0) return;
      const inBlockContainer = BLOCK_CONTAINERS.has(node.type);
      const next: MdastNode[] = [];

      for (const child of node.children) {
        if (child.type === 'html') {
          const verbatim = sliceSource(child, rawDoc) || child.value || '';
          if (!inBlockContainer && BR_TAG_RE.test(verbatim.trim())) {
            next.push({ type: 'break' });
          } else if (verbatim.length > 0) {
            next.push(inBlockContainer ? makeRawBlock(verbatim) : makeRawInline(verbatim));
          }
          continue;
        }
        if (child.type === 'footnoteDefinition' || child.type === 'definition') {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawBlock(verbatim));
            continue;
          }
        }
        if (child.type === 'footnoteReference' || child.type === 'linkReference' || child.type === 'imageReference') {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawInline(verbatim));
            continue;
          }
        }
        if (child.type === 'image' && !isBlobImageSrc(child.url ?? '')) {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawInline(verbatim));
            continue;
          }
        }
        walk(child);
        next.push(child);
      }

      node.children = next;
    };

    walk(tree);
  };
}

/**
 * remark-gfm's post-pass turns backslash-escaped addresses (`user\@example.com`, `https\://a.com`,
 * `www\.a.com`) into synthetic `link` nodes that carry no source `position`. Genuine Markdown links
 * and unescaped GFM autolinks always have `position`. Unwrap those synthetic links back to text so
 * escaped text round-trips cleanly.
 */
export function remarkUnwrapEscapedAutolinks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (!node.children || node.children.length === 0) return;
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'link' && !child.position && child.children) {
          for (const inner of child.children) {
            walk(inner);
            next.push(inner);
          }
          continue;
        }
        walk(child);
        next.push(child);
      }
      // Merge adjacent text nodes so downstream transforms see unbroken text.
      const merged: MdastNode[] = [];
      for (const child of next) {
        const prev = merged[merged.length - 1];
        if (child.type === 'text' && prev?.type === 'text') {
          prev.value = (prev.value ?? '') + (child.value ?? '');
          prev.position = undefined;
        } else {
          merged.push(child);
        }
      }
      node.children = merged;
    };
    walk(tree);
  };
}

/**
 * Converts single newlines inside paragraph/inline text nodes into mdast `break` nodes (<br />)
 * so plain multi-line descriptions show line breaks as typed.
 */
export function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (SKIP_BREAKS.has(node.type) || !node.children) return;
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && child.value && child.value.includes('\n')) {
          const parts = child.value.split('\n');
          parts.forEach((part, index) => {
            if (part.length > 0) {
              next.push({ type: 'text', value: part });
            }
            if (index < parts.length - 1) {
              next.push({ type: 'break' });
            }
          });
          continue;
        }
        walk(child);
        next.push(child);
      }
      node.children = next;
    };
    walk(tree);
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

/**
 * Highlights `@Name` for listed mentions, matching longest names first, outside code and links.
 * Produces `span[data-mention-id]` nodes via mdast `data.hName` / `data.hProperties`.
 */
export function createRemarkMentions(mentions: readonly MarkdownMention[]) {
  const sorted = [...mentions]
    .filter((person) => person.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  if (sorted.length === 0) {
    return () => () => {};
  }

  const byName = new Map<string, MarkdownMention>();
  for (const person of sorted) {
    if (!byName.has(person.name)) byName.set(person.name, person);
  }
  const alternation = sorted.map((person) => escapeRegExp(person.name)).join('|');
  const pattern = new RegExp(`@(${alternation})`, 'gu');

  return () => (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (SKIP_MENTIONS.has(node.type) || !node.children) return;
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && child.value && child.value.includes('@')) {
          const text = child.value;
          pattern.lastIndex = 0;
          let cursor = 0;
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(text)) !== null) {
            const at = match.index;
            const full = match[0];
            const name = match[1];
            const end = at + full.length;
            const prevChar = at > 0 ? text[at - 1] : '';
            const nextChar = end < text.length ? text[end] : '';
            // Do not match inside email addresses (foo@Alice) or as a prefix of a longer word (@Al inside @Albert).
            const precededByWord = prevChar !== '' && WORD_CHAR_RE.test(prevChar);
            const followedByWord =
              nextChar !== '' && WORD_CHAR_RE.test(nextChar) && WORD_CHAR_RE.test(name[name.length - 1] ?? '');
            if (precededByWord || followedByWord) {
              continue;
            }
            if (at > cursor) {
              next.push({ type: 'text', value: text.slice(cursor, at) });
            }
            const person = byName.get(name);
            next.push({
              type: 'markdownMention',
              data: {
                hName: 'span',
                hProperties: {
                  'data-mention': person?.id ?? '',
                  className: 'rounded bg-mention px-1 py-0.5 font-medium text-foreground',
                },
              },
              children: [{ type: 'text', value: full }],
            });
            cursor = end;
          }
          if (cursor === 0) {
            next.push(child);
          } else if (cursor < text.length) {
            next.push({ type: 'text', value: text.slice(cursor) });
          }
          continue;
        }
        walk(child);
        next.push(child);
      }
      node.children = next;
    };
    walk(tree);
  };
}
