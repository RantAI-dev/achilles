// Markdown -> static HTML (via react-markdown + remark-gfm) -> ProseMirror document.
// Also holds paste-detection helpers for plain Markdown, Mermaid diagrams and sanitized HTML.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { DOMParser as PmDOMParser, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import { recordBlockSource, type BlockSourceSpan } from './blockSource';
import {
  remarkPreserveUnsupported,
  remarkSoftBreaks,
  remarkUnwrapEscapedAutolinks,
  type MdastNode,
} from './remarkPlugins';
import { getMarkdownSchema } from './schema';
import { isSoleNbsp, unpackTaskListItem } from './taskListItem';
import { isAllowedLinkUrl, isBlobImageSrc, isInAppLinkUrl } from './urlPolicy';

function isElementOfType(node: React.ReactNode, tag: string, component: unknown): node is React.ReactElement<Record<string, unknown>> {
  return React.isValidElement(node) && (node.type === tag || node.type === component);
}

function makeHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
  const Tag = `h${level}` as const;
  return ({ children }: { children?: React.ReactNode }) =>
    React.createElement(Tag, null, isSoleNbsp(children) ? null : children);
}

const EditorImageElement: NonNullable<Components['img']> = ({ src, alt, title }) => {
  if (!src) return null;
  // Render as an inert div so parsing HTML into DOM never triggers browser image fetches
  // and React 19 never injects `<link rel="preload" as="image">`.
  return React.createElement('div', {
    'data-md-img': '',
    'data-src': src,
    'data-alt': alt ?? '',
    'data-title': title ?? '',
  });
};

const EditorParagraphElement: NonNullable<Components['p']> = ({ children }) => {
  // Empty paragraph sentinel (`&nbsp;`) becomes an empty `<p></p>`.
  if (isSoleNbsp(children)) return React.createElement('p');
  // Unwrap standalone block image paragraphs so TipTap does not leave empty sibling paragraphs.
  const list = React.Children.toArray(children);
  if (list.length === 1 && isElementOfType(list[0], 'img', EditorImageElement)) {
    return list[0];
  }
  return React.createElement('p', null, children);
};

const EDITOR_COMPONENTS: Components = {
  p: EditorParagraphElement,
  h1: makeHeading(1),
  h2: makeHeading(2),
  h3: makeHeading(3),
  h4: makeHeading(4),
  h5: makeHeading(5),
  h6: makeHeading(6),
  ul: ({ className, children }) => {
    if (className?.includes('contains-task-list')) {
      return React.createElement('ul', { 'data-type': 'taskList' }, children);
    }
    return React.createElement('ul', null, children);
  },
  li: ({ className, children }) => {
    if (className?.includes('task-list-item')) {
      const unpacked = unpackTaskListItem(children, EditorParagraphElement, { emptyNbsp: true });
      if (unpacked) {
        const rest = isSoleNbsp(unpacked.rest) ? [] : unpacked.rest;
        return React.createElement(
          'li',
          { 'data-type': 'taskItem', 'data-checked': unpacked.checked ? 'true' : 'false' },
          React.createElement('div', null, rest),
        );
      }
    }
    if (isSoleNbsp(children)) return React.createElement('li', null, React.createElement('p'));
    return React.createElement('li', null, children);
  },
  a: ({ href, title, children }) => {
    if (!href || !isAllowedLinkUrl(href)) {
      return React.createElement(React.Fragment, null, children);
    }
    const inApp = isInAppLinkUrl(href);
    return React.createElement(
      'a',
      inApp
        ? { href, title: title || undefined }
        : { href, title: title || undefined, target: '_blank', rel: 'noopener noreferrer' },
      children,
    );
  },
  img: EditorImageElement,
  pre: ({ children }) => {
    const child = React.Children.toArray(children)[0];
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
      const cls = child.props.className ?? '';
      const raw = typeof child.props.children === 'string'
        ? child.props.children
        : Array.isArray(child.props.children)
          ? child.props.children.join('')
          : '';
      // remark-rehype appends a single trailing newline to every non-empty code block.
      const code = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
      const langMatch = /(?:^|\s)language-([^\s]+)/.exec(cls);
      const lang = langMatch?.[1] ?? undefined;
      return React.createElement(
        'pre',
        lang ? { 'data-language': lang } : null,
        React.createElement('code', lang ? { className: `language-${lang}` } : null, code),
      );
    }
    return React.createElement('pre', null, children);
  },
};

const EDITOR_REMARK_PLUGINS = [
  remarkGfm,
  remarkUnwrapEscapedAutolinks,
  remarkPreserveUnsupported,
  remarkSoftBreaks,
];

function renderMarkdownToHtmlWithSpans(markdown: string): { html: string; spans: Array<BlockSourceSpan | null> } {
  const spans: Array<BlockSourceSpan | null> = [];
  const captureTopLevel = () => (tree: MdastNode) => {
    const children = tree.children ?? [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      const start = child.position?.start?.offset;
      const end = child.position?.end?.offset;
      if (
        typeof start === 'number' &&
        typeof end === 'number' &&
        start >= 0 &&
        end >= start &&
        end <= markdown.length
      ) {
        spans.push({ source: markdown, start, end, index: i });
      } else {
        spans.push(null);
      }
    }
  };

  const html = renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: [...EDITOR_REMARK_PLUGINS, captureTopLevel],
        components: EDITOR_COMPONENTS,
        urlTransform: (url) => url,
      },
      markdown,
    ),
  );
  return { html, spans };
}

/** Renders Markdown to TipTap-compatible static HTML via react-markdown + remark-gfm. */
export function markdownToEditorHtml(markdown: string): string {
  if (!markdown) return '<p></p>';
  return renderMarkdownToHtmlWithSpans(markdown).html;
}

const BLOCK_TAGS = new Set([
  'body',
  'div',
  'p',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
]);

function normalizeDomNewlines(root: globalThis.Node, pasted: boolean): void {
  if (root.nodeType === 1 && (root as Element).localName === 'pre') return;
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      const val = child.nodeValue ?? '';
      if (val.includes('\n') || val.includes('\r')) {
        if (pasted) {
          const parentTag = root.nodeType === 1 ? (root as Element).localName : '';
          const isBlockContainer = BLOCK_TAGS.has(parentTag) && parentTag !== 'p' && !/^h[1-6]$/.test(parentTag);
          if (isBlockContainer && /^[\s\r\n]+$/.test(val)) {
            root.removeChild(child);
          } else {
            child.nodeValue = val.replace(/\r?\n+/g, ' ');
          }
        } else {
          const cleaned = val.replace(/\r?\n+/g, '');
          if (cleaned.length === 0) root.removeChild(child);
          else child.nodeValue = cleaned;
        }
      }
    } else if (child.nodeType === 1) {
      normalizeDomNewlines(child, pasted);
    }
  }
}

/**
 * Parses HTML into a ProseMirror document without running scripts or fetching external resources.
 * When `pasted` is true, line breaks inside pasted HTML text become spaces (per HTML whitespace rules);
 * when false (output of `markdownToEditorHtml`), only inter-element layout newlines are stripped so
 * intentional leading/trailing spaces round-trip cleanly.
 */
export function parseHtmlToDoc(
  html: string,
  schema: Schema = getMarkdownSchema(),
  options: { pasted?: boolean } = {},
): PmNode {
  const parser = new window.DOMParser();
  const parsed = parser.parseFromString(`<body>${html}</body>`, 'text/html');
  const pasted = options.pasted === true;
  normalizeDomNewlines(parsed.body, pasted);
  return PmDOMParser.fromSchema(schema).parse(parsed.body, { preserveWhitespace: !pasted });
}

/**
 * Parses Markdown into a ProseMirror document using react-markdown + remark-gfm -> TipTap schema.
 * Records the exact original source slice on each 1-to-1 top-level ProseMirror block node in a
 * WeakMap so untouched blocks serialize back verbatim with their original inter-block blank lines.
 */
export function parseMarkdownToDoc(markdown: string, schema: Schema = getMarkdownSchema()): PmNode {
  if (!markdown) {
    return schema.nodes.doc.create(null, [schema.nodes.paragraph.create()]);
  }
  const { html, spans } = renderMarkdownToHtmlWithSpans(markdown);
  const parser = new window.DOMParser();
  const parsed = parser.parseFromString(`<body>${html}</body>`, 'text/html');
  normalizeDomNewlines(parsed.body, false);

  const pmParser = PmDOMParser.fromSchema(schema);
  const topNodes = Array.from(parsed.body.childNodes).filter(
    (node) => node.nodeType === 1 || (node.nodeType === 3 && (node.nodeValue ?? '').length > 0),
  );

  // Match top-level blocks strictly 1-to-1; never guess if counts diverge or a block splits.
  if (topNodes.length === spans.length && spans.length > 0) {
    const blocks: PmNode[] = [];
    for (let i = 0; i < topNodes.length; i += 1) {
      const wrapper = parsed.createElement('div');
      wrapper.appendChild(topNodes[i].cloneNode(true));
      const subDoc = pmParser.parse(wrapper, { preserveWhitespace: true });
      const span = spans[i];
      if (subDoc.childCount === 1 && span) {
        const block = subDoc.firstChild!;
        recordBlockSource(block, span);
        blocks.push(block);
      } else {
        subDoc.forEach((child) => blocks.push(child));
      }
    }
    if (blocks.length > 0) {
      return schema.nodes.doc.create(null, blocks);
    }
  }

  return pmParser.parse(parsed.body, { preserveWhitespace: true });
}

const MERMAID_START_RE =
  /^\s*(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|mindmap|timeline|gitGraph)(?:\s|$)/;

/** True if the first non-empty line starts a Mermaid diagram declaration. */
export function looksLikeMermaid(text: string): boolean {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (!firstLine) return false;
  return MERMAID_START_RE.test(firstLine);
}

const MARKDOWN_SYNTAX_PATTERNS: readonly RegExp[] = [
  /^#{1,6}\s+\S/m, // ATX heading
  /^```/m, // fenced code block
  /^>\s+\S/m, // blockquote
  /^\s*[-*+]\s+\[[ xX]\]\s+/m, // task list
  /^\s*[-*+]\s+\S/m, // bullet list
  /^\s*\d+\.\s+\S/m, // ordered list
  /^\s*(?:---|\*\*\*|___)\s*$/m, // horizontal rule
  /^\|.+\|\s*\n\|[\s:|-]+\|/m, // GFM table
  /\*\*[^*\n]+\*\*/, // bold
  /~~[^~\n]+~~/, // strikethrough
  /`[^`\n]+`/, // inline code
  /!?\[[^\]\n]+\]\([^)\n]+\)/, // link or image
];

/** True when plain pasted text contains clear Markdown formatting syntax. */
export function looksLikeMarkdown(text: string): boolean {
  return MARKDOWN_SYNTAX_PATTERNS.some((re) => re.test(text));
}

const ALLOWED_PASTE_TAGS = new Set([
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'strike',
  'code',
  'pre',
  'a',
  'ul',
  'ol',
  'li',
  'blockquote',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'img',
  'div',
  'span',
  'input',
]);

const DROP_PASTE_TAGS = new Set(['script', 'style', 'noscript', 'iframe', 'object', 'embed', 'svg', 'head', 'meta', 'link']);

/**
 * Cleans pasted HTML so only elements/marks supported by the editor remain, disallowed links become
 * plain text, and images from other sites are dropped while keeping their alt text.
 */
export function sanitizePastedHtml(html: string): string {
  const parser = new window.DOMParser();
  const doc = parser.parseFromString(`<body>${html}</body>`, 'text/html');

  const cleanNode = (node: globalThis.Node): globalThis.Node | null => {
    if (node.nodeType === 3) {
      return doc.createTextNode(node.nodeValue ?? '');
    }
    if (node.nodeType !== 1) return null;
    const el = node as HTMLElement;
    const tag = el.localName.toLowerCase();
    if (DROP_PASTE_TAGS.has(tag)) return null;

    if (tag === 'div' && el.hasAttribute('data-md-img')) {
      const src = el.getAttribute('data-src') ?? '';
      const alt = el.getAttribute('data-alt') ?? '';
      if (isBlobImageSrc(src)) {
        const placeholder = doc.createElement('div');
        placeholder.setAttribute('data-md-img', '');
        placeholder.setAttribute('data-src', src);
        placeholder.setAttribute('data-alt', alt);
        const title = el.getAttribute('data-title');
        if (title) placeholder.setAttribute('data-title', title);
        return placeholder;
      }
      return alt ? doc.createTextNode(alt) : null;
    }

    if (tag === 'img') {
      const src = el.getAttribute('src') ?? '';
      const alt = el.getAttribute('alt') ?? '';
      if (isBlobImageSrc(src)) {
        const placeholder = doc.createElement('div');
        placeholder.setAttribute('data-md-img', '');
        placeholder.setAttribute('data-src', src);
        placeholder.setAttribute('data-alt', alt);
        const title = el.getAttribute('title');
        if (title) placeholder.setAttribute('data-title', title);
        return placeholder;
      }
      // Drop remote/data images, keeping their alt text as plain text.
      return alt ? doc.createTextNode(alt) : null;
    }

    if (tag === 'a') {
      const href = el.getAttribute('href') ?? '';
      if (!isAllowedLinkUrl(href)) {
        const frag = doc.createDocumentFragment();
        for (const child of Array.from(el.childNodes)) {
          const cleaned = cleanNode(child);
          if (cleaned) frag.appendChild(cleaned);
        }
        return frag;
      }
    }

    if (!ALLOWED_PASTE_TAGS.has(tag)) {
      const frag = doc.createDocumentFragment();
      for (const child of Array.from(el.childNodes)) {
        const cleaned = cleanNode(child);
        if (cleaned) frag.appendChild(cleaned);
      }
      return frag;
    }

    // Preserve TipTap task list data attributes and safe attributes only.
    const out = doc.createElement(tag);
    if (tag === 'a') {
      out.setAttribute('href', el.getAttribute('href')!);
      const title = el.getAttribute('title');
      if (title) out.setAttribute('title', title);
    } else if (tag === 'ol') {
      const start = el.getAttribute('start');
      if (start && /^\d+$/.test(start)) out.setAttribute('start', start);
    } else if (tag === 'ul' && el.getAttribute('data-type') === 'taskList') {
      out.setAttribute('data-type', 'taskList');
    } else if (tag === 'li' && el.getAttribute('data-type') === 'taskItem') {
      out.setAttribute('data-type', 'taskItem');
      out.setAttribute('data-checked', el.getAttribute('data-checked') === 'true' ? 'true' : 'false');
    } else if (tag === 'code') {
      const cls = el.getAttribute('class') ?? '';
      const lang = /(?:^|\s)(language-[A-Za-z0-9_+#.-]+)/.exec(cls);
      if (lang) out.setAttribute('class', lang[1]);
    } else if (tag === 'th' || tag === 'td') {
      const align = el.style?.textAlign || el.getAttribute('align');
      if (align === 'left' || align === 'center' || align === 'right') {
        out.setAttribute('style', `text-align: ${align}`);
      }
    } else if (tag === 'input' && el.getAttribute('type') === 'checkbox') {
      out.setAttribute('type', 'checkbox');
      if (el.hasAttribute('checked')) out.setAttribute('checked', '');
    }

    for (const child of Array.from(el.childNodes)) {
      const cleaned = cleanNode(child);
      if (cleaned) out.appendChild(cleaned);
    }
    return out;
  };

  const container = doc.createElement('div');
  for (const child of Array.from(doc.body.childNodes)) {
    const cleaned = cleanNode(child);
    if (cleaned) container.appendChild(cleaned);
  }
  return container.innerHTML;
}
