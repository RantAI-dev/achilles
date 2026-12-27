// Pure-TypeScript remark plugins operating on the mdast tree passed by react-markdown.
// Zero transitive package imports (no mdast-util-* or unist-util-*).
import type { MarkdownMention } from './types';
import { isAllowedLinkUrl, isBlobImageSrc } from './urlPolicy';

export interface MdastPosition {
  start?: { line?: number; column?: number; offset?: number };
  end?: { line?: number; column?: number; offset?: number };
}

export interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  title?: string | null;
  label?: string | null;
  position?: MdastPosition;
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
 * Strips enclosing blockquote (`> `) and list-item continuation indentation from lines 2+ of a raw
 * source slice (such as a multi-line footnoteDefinition inside a quote or list) so re-serializing
 * the enclosing container never doubles its prefix on every edit.
 */
function stripContainerPrefixes(raw: string, quoteDepth: number, listIndent: number): string {
  if ((quoteDepth === 0 && listIndent === 0) || !raw.includes('\n')) return raw;
  const lines = raw.split('\n');
  return lines
    .map((line, index) => {
      if (index === 0) return line;
      let rest = line;
      for (let q = 0; q < quoteDepth; q += 1) {
        const stripped = rest.replace(/^[ \t]{0,3}>[ \t]?/, '');
        if (stripped === rest) break;
        rest = stripped;
      }
      if (listIndent > 0) {
        const re = new RegExp(`^ {1,${listIndent}}`);
        rest = rest.replace(re, '');
      }
      return rest;
    })
    .join('\n');
}

function hasImageDescendant(node: MdastNode): boolean {
  if (node.type === 'image') return true;
  if (!node.children) return false;
  return node.children.some(hasImageDescendant);
}

/**
 * Editor-only remark plugin that preserves unsupported Markdown syntax (raw HTML blocks/inlines,
 * footnotes, reference definitions, non-blob images, linked images, `<br>` inside table cells,
 * and links whose URL is refused by `isAllowedLinkUrl`) word for word in read-only raw nodes so
 * opening and editing a document never silently drops or rewrites them.
 */
export function remarkPreserveUnsupported() {
  return (tree: MdastNode, file?: { value?: unknown }) => {
    const rawDoc = typeof file?.value === 'string' ? file.value : String(file?.value ?? '');

    const makeRawBlock = (raw: string, position?: MdastPosition): MdastNode => ({
      type: 'rawBlock',
      position,
      data: {
        hName: 'div',
        hProperties: { 'data-md-raw-block': '', 'data-raw': raw },
      },
    });

    const makeRawInline = (raw: string, position?: MdastPosition): MdastNode => ({
      type: 'rawInline',
      position,
      data: {
        hName: 'span',
        hProperties: { 'data-md-raw-inline': '', 'data-raw': raw },
      },
    });

    const walk = (node: MdastNode, quoteDepth: number, listIndent: number, inTableCell: boolean) => {
      if (!node.children || node.children.length === 0) return;
      const inBlockContainer = BLOCK_CONTAINERS.has(node.type);
      const nextQuoteDepth = node.type === 'blockquote' ? quoteDepth + 1 : quoteDepth;
      const nextListIndent =
        node.type === 'listItem'
          ? listIndent + Math.max(2, (node.children[0]?.position?.start?.column ?? 3) - (node.position?.start?.column ?? 1))
          : listIndent;
      const nextInTableCell = inTableCell || node.type === 'tableCell';
      const next: MdastNode[] = [];

      for (const child of node.children) {
        if (child.type === 'html') {
          // remark already strips enclosing blockquote `> ` and list indentation from `child.value`.
          const verbatim = child.value ?? sliceSource(child, rawDoc);
          if (!inBlockContainer && !nextInTableCell && BR_TAG_RE.test(verbatim.trim())) {
            next.push({ type: 'break', position: child.position });
          } else if (verbatim.length > 0) {
            next.push(
              inBlockContainer
                ? makeRawBlock(verbatim, child.position)
                : makeRawInline(verbatim, child.position),
            );
          }
          continue;
        }
        if (child.type === 'footnoteDefinition' || child.type === 'definition') {
          const raw = stripContainerPrefixes(sliceSource(child, rawDoc), nextQuoteDepth, nextListIndent);
          if (raw.length > 0) {
            next.push(makeRawBlock(raw, child.position));
            continue;
          }
        }
        if (child.type === 'footnoteReference' || child.type === 'linkReference' || child.type === 'imageReference') {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawInline(verbatim, child.position));
            continue;
          }
        }
        // Preserve links containing images (since image is a block node in the editor) and links
        // whose address is refused (must stay in source text while rendering without a link).
        if (child.type === 'link' && (hasImageDescendant(child) || !isAllowedLinkUrl(child.url ?? ''))) {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawInline(verbatim, child.position));
            continue;
          }
        }
        if (child.type === 'image' && !isBlobImageSrc(child.url ?? '')) {
          const verbatim = sliceSource(child, rawDoc);
          if (verbatim.length > 0) {
            next.push(makeRawInline(verbatim, child.position));
            continue;
          }
        }
        walk(child, nextQuoteDepth, nextListIndent, nextInTableCell);
        next.push(child);
      }

      node.children = next;
    };

    walk(tree, 0, 0, false);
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

export { prepareMarkdownMentions, type PreparedMarkdownMentions } from './mentionShield';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function makeMentionNode(person: MarkdownMention): MdastNode {
  return {
    type: 'markdownMention',
    data: {
      hName: 'span',
      hProperties: {
        'data-mention': person.id,
        className: 'rounded bg-mention px-1 py-0.5 font-medium text-foreground',
      },
    },
    children: [{ type: 'text', value: `@${person.name}` }],
  };
}

/**
 * Highlights `@Name` for listed mentions, matching longest names first, outside code and links.
 * Produces `span[data-mention]` nodes via mdast `data.hName` / `data.hProperties` with plain text
 * children (never raw HTML). When `tokens` from `prepareMarkdownMentions` are supplied, shielded
 * names containing Markdown characters render literally inside the highlight and restore cleanly
 * inside links/images/code.
 */
export function createRemarkMentions(
  mentions: readonly MarkdownMention[],
  tokens?: ReadonlyMap<string, MarkdownMention>,
) {
  if (tokens && tokens.size > 0) {
    const tokenPattern = new RegExp(
      [...tokens.keys()].map(escapeRegExp).join('|'),
      'g',
    );
    const restoreText = (value: string) =>
      value.replace(tokenPattern, (tok) => {
        const person = tokens.get(tok);
        return person ? `@${person.name}` : tok;
      });
    const restoreFields = (node: MdastNode) => {
      for (const field of ['value', 'url', 'alt', 'title', 'label'] as const) {
        const text = node[field];
        if (typeof text === 'string') node[field] = restoreText(text);
      }
    };
    const restoreSkipped = (node: MdastNode) => {
      restoreFields(node);
      for (const child of node.children ?? []) restoreSkipped(child);
    };
    return () => (tree: MdastNode) => {
      const walk = (node: MdastNode) => {
        if (SKIP_MENTIONS.has(node.type)) {
          restoreSkipped(node);
          return;
        }
        restoreFields(node);
        if (!node.children) return;
        const next: MdastNode[] = [];
        for (const child of node.children) {
          if (child.type === 'text' && child.value) {
            const text = child.value;
            tokenPattern.lastIndex = 0;
            let cursor = 0;
            let match: RegExpExecArray | null;
            while ((match = tokenPattern.exec(text)) !== null) {
              const person = tokens.get(match[0]);
              if (!person) continue;
              if (match.index > cursor) {
                next.push({ type: 'text', value: text.slice(cursor, match.index) });
              }
              next.push(makeMentionNode(person));
              cursor = match.index + match[0].length;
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
            next.push(makeMentionNode(person ?? { id: '', name }));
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
