import { getSchema, type Extensions } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { StarterKit } from '@tiptap/starter-kit';
import type { Schema } from '@tiptap/pm/model';
import { isAllowedLinkUrl, isBareLinkAddress, isBlobImageSrc } from './urlPolicy';

type Align = 'left' | 'center' | 'right' | null;

function parseAlign(element: HTMLElement): Align {
  const raw = element.style?.textAlign || element.getAttribute('align') || '';
  return raw === 'left' || raw === 'center' || raw === 'right' ? raw : null;
}

const alignAttribute = {
  align: {
    default: null as Align,
    parseHTML: (element: HTMLElement) => parseAlign(element),
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs.align ? { style: `text-align: ${attrs.align as string}` } : {},
  },
};

const MarkdownTableHeader = TableHeader.extend({
  content: 'paragraph',
  addAttributes() {
    return { ...this.parent?.(), ...alignAttribute };
  },
});

const MarkdownTableCell = TableCell.extend({
  content: 'paragraph',
  addAttributes() {
    return { ...this.parent?.(), ...alignAttribute };
  },
});

const MarkdownTable = Table.configure({ resizable: false });

const MarkdownTaskItem = TaskItem.configure({ nested: true });

// Allow code marks to combine with link, bold, italic and strike (as Markdown supports `[`code`](url)` and `**`code`**`).
const MarkdownKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((ext) => {
      if (ext.name === 'code') {
        return ext.extend({ excludes: '' });
      }
      if (ext.name === 'hardBreak') {
        return ext.extend({
          addKeyboardShortcuts() {
            const parent = this.parent?.() ?? {};
            const guarded = () => {
              const { $from } = this.editor.state.selection;
              for (let depth = $from.depth; depth > 0; depth -= 1) {
                const name = $from.node(depth).type.name;
                if (name === 'tableCell' || name === 'tableHeader') return true;
              }
              return this.editor.commands.setHardBreak();
            };
            return { ...parent, 'Shift-Enter': guarded, 'Mod-Enter': guarded };
          },
        });
      }
      if (ext.name === 'codeBlock') {
        return ext.extend({
          addAttributes() {
            return {
              language: {
                default: null,
                parseHTML: (element: HTMLElement) => {
                  const code = element.querySelector('code');
                  const cls = code?.getAttribute('class') ?? element.getAttribute('data-language') ?? '';
                  const match = /(?:^|\s)language-([^\s]+)/.exec(cls);
                  const lang = match?.[1]?.trim() || element.getAttribute('data-language')?.trim() || null;
                  return lang || null;
                },
                renderHTML: (attrs: Record<string, unknown>) =>
                  attrs.language ? { 'data-language': attrs.language as string } : {},
              },
            };
          },
        });
      }
      return ext;
    });
  },
});

const MarkdownImage = Image.extend({
  parseHTML() {
    return [
      {
        tag: 'div[data-md-img]',
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const src = el.getAttribute('data-src');
          if (!src) return false;
          const width = Number(el.getAttribute('data-width'));
          const height = Number(el.getAttribute('data-height'));
          return {
            src,
            alt: el.getAttribute('data-alt') || null,
            title: el.getAttribute('data-title') || null,
            width: Number.isFinite(width) && width > 0 ? width : null,
            height: Number.isFinite(height) && height > 0 ? height : null,
          };
        },
      },
      {
        tag: 'img[src]',
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const src = el.getAttribute('src') ?? '';
          if (!isBlobImageSrc(src)) return false;
          const width = Number(el.getAttribute('width'));
          const height = Number(el.getAttribute('height'));
          return {
            src,
            alt: el.getAttribute('alt') || null,
            title: el.getAttribute('title') || null,
            width: Number.isFinite(width) && width > 0 ? width : null,
            height: Number.isFinite(height) && height > 0 ? height : null,
          };
        },
      },
    ];
  },
  addInputRules: () => [],
  addNodeView: null,
  renderHTML({ node }) {
    return [
      'div',
      {
        'data-md-img': '',
        'data-src': (node.attrs.src as string | null) ?? '',
        'data-alt': (node.attrs.alt as string | null) ?? '',
        'data-title': (node.attrs.title as string | null) ?? '',
      },
    ];
  },
}).configure({ inline: false, allowBase64: false, resize: false });

export function createMarkdownExtensions(extra: Extensions = []): Extensions {
  return [
    MarkdownKit.configure({
      underline: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        defaultProtocol: 'https',
        HTMLAttributes: {
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        isAllowedUri: (url) => isAllowedLinkUrl(url) || isBareLinkAddress(url),
      },
    }),
    TaskList,
    MarkdownTaskItem,
    MarkdownTable,
    TableRow,
    MarkdownTableHeader,
    MarkdownTableCell,
    MarkdownImage,
    ...extra,
  ];
}

let cachedSchema: Schema | null = null;

export function getMarkdownSchema(): Schema {
  if (!cachedSchema) {
    cachedSchema = getSchema(createMarkdownExtensions());
  }
  return cachedSchema;
}
