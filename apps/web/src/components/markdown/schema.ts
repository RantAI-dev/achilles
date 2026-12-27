import { Extension, getSchema, Node, type Extensions } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { StarterKit } from '@tiptap/starter-kit';
import type { Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { isAllowedLinkUrl, isBareLinkAddress, isBlobImageSrc, normalizeLinkInput } from './urlPolicy';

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

const MarkdownTable = Table.extend({
  addKeyboardShortcuts() {
    // Tab moves across existing cells, and in the last cell returns false so focus leaves the
    // table and editor instead of adding rows forever. Adding rows uses the visible table control.
    return {
      Tab: () => this.editor.commands.goToNextCell(),
      'Shift-Tab': () => this.editor.commands.goToPreviousCell(),
    };
  },
}).configure({ resizable: false });

const CHECK_SVG_NS = 'http://www.w3.org/2000/svg';

function createCheckSvg(): SVGSVGElement {
  const svg = document.createElementNS(CHECK_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'pointer-events-none h-3 w-3 text-primary-foreground');
  const path = document.createElementNS(CHECK_SVG_NS, 'path');
  path.setAttribute('d', 'M20 6 9 17l-5-5');
  svg.appendChild(path);
  return svg;
}

const MarkdownTaskItem = TaskItem.extend({
  addNodeView() {
    return ({ node, getPos, editor }) => {
      const li = document.createElement('li');
      li.dataset.type = 'taskItem';
      li.dataset.checked = String(Boolean(node.attrs.checked));

      const label = document.createElement('label');
      label.contentEditable = 'false';
      label.className = 'relative mt-[3px] inline-flex h-4 w-4 shrink-0 items-center justify-center';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(node.attrs.checked);
      checkbox.disabled = !editor.isEditable;
      checkbox.className =
        'peer h-4 w-4 cursor-pointer appearance-none rounded-[4px] border border-input bg-background transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 checked:border-primary checked:bg-primary disabled:cursor-not-allowed disabled:opacity-50';

      const checkIcon = createCheckSvg();
      checkIcon.style.position = 'absolute';
      checkIcon.style.display = checkbox.checked ? 'block' : 'none';

      const syncCheckedVisual = (checked: boolean) => {
        checkbox.checked = checked;
        li.dataset.checked = String(checked);
        checkIcon.style.display = checked ? 'block' : 'none';
      };

      checkbox.addEventListener('change', (event) => {
        if (!editor.isEditable) {
          checkbox.checked = Boolean(li.dataset.checked === 'true');
          return;
        }
        const checked = (event.target as HTMLInputElement).checked;
        if (typeof getPos === 'function') {
          const pos = getPos();
          if (typeof pos === 'number') {
            const current = editor.state.doc.nodeAt(pos);
            if (current) {
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, checked }),
              );
            }
          }
        }
      });

      label.append(checkbox, checkIcon);
      const content = document.createElement('div');
      li.append(label, content);

      return {
        dom: li,
        contentDOM: content,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          syncCheckedVisual(Boolean(updatedNode.attrs.checked));
          checkbox.disabled = !editor.isEditable;
          return true;
        },
      };
    };
  },
}).configure({ nested: true });

const policyGuardKey = new PluginKey('markdownSchemaPolicyGuard');

/**
 * Defense-in-depth invariant plugin: no transaction (paste, autolink, setLink, insertContent, etc.)
 * may leave a link mark outside `isAllowedLinkUrl` or an image node outside `isBlobImageSrc`.
 */
const SchemaPolicyGuard = Extension.create({
  name: 'markdownSchemaPolicyGuard',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: policyGuardKey,
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          const linkType = newState.schema.marks.link;
          const imageType = newState.schema.nodes.image;
          const badLinks: Array<{ from: number; to: number; mark: ReturnType<typeof linkType.create> }> = [];
          const badImages: Array<{ from: number; to: number; alt: string }> = [];

          newState.doc.descendants((node, pos) => {
            if (node.type === imageType) {
              const src = typeof node.attrs.src === 'string' ? node.attrs.src : '';
              if (!isBlobImageSrc(src)) {
                const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
                badImages.push({ from: pos, to: pos + node.nodeSize, alt });
              }
              return false;
            }
            if (node.isInline && node.marks.length > 0) {
              for (const mark of node.marks) {
                if (mark.type === linkType) {
                  const href = typeof mark.attrs.href === 'string' ? mark.attrs.href : '';
                  if (!isAllowedLinkUrl(href)) {
                    badLinks.push({ from: pos, to: pos + node.nodeSize, mark });
                  }
                }
              }
            }
            return true;
          });

          if (badLinks.length === 0 && badImages.length === 0) return null;

          const tr = newState.tr;
          for (const item of badLinks) {
            tr.removeMark(item.from, item.to, item.mark);
          }
          // Replace bad images from end to start so earlier positions remain valid.
          for (let i = badImages.length - 1; i >= 0; i -= 1) {
            const img = badImages[i];
            if (img.alt) {
              tr.replaceWith(
                img.from,
                img.to,
                newState.schema.nodes.paragraph.create(null, newState.schema.text(img.alt)),
              );
            } else {
              tr.delete(img.from, img.to);
            }
          }
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});

// Allow code marks to combine with link, bold, italic and strike (as Markdown supports `[`code`](url)` and `**`code`**`).
// Enforce `isAllowedLinkUrl` on every link creation path (parseHTML, setLink, toggleLink, autolink).
const MarkdownKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((ext) => {
      if (ext.name === 'listItem') {
        // Allow list items to start with any block (code block, blockquote, raw HTML) as Markdown permits.
        return ext.extend({ content: 'block+' });
      }
      if (ext.name === 'code') {
        return ext.extend({ excludes: '' });
      }
      if (ext.name === 'link') {
        return ext.extend({
          parseHTML() {
            return [
              {
                tag: 'a[href]',
                getAttrs: (element: string | HTMLElement) => {
                  if (typeof element === 'string') return false;
                  const href = element.getAttribute('href') ?? '';
                  if (!isAllowedLinkUrl(href)) return false;
                  return {
                    href,
                    title: element.getAttribute('title') || null,
                  };
                },
              },
            ];
          },
          addCommands() {
            return {
              setLink:
                (attrs: { href: string; target?: string | null; rel?: string | null; class?: string | null }) =>
                ({ chain }: { chain: () => { setMark: (name: string, attrs: Record<string, unknown>) => { run: () => boolean } } }) => {
                  if (!attrs?.href || !isAllowedLinkUrl(attrs.href)) return false;
                  return chain().setMark('link', attrs).run();
                },
              toggleLink:
                (attrs: { href: string; target?: string | null; rel?: string | null; class?: string | null }) =>
                ({ chain }: { chain: () => { toggleMark: (name: string, attrs: Record<string, unknown>) => { run: () => boolean } } }) => {
                  if (!attrs?.href || !isAllowedLinkUrl(attrs.href)) return false;
                  return chain().toggleMark('link', attrs).run();
                },
              unsetLink:
                () =>
                ({ chain }: { chain: () => { unsetMark: (name: string, opts?: { extendEmptyMarkRange?: boolean }) => { run: () => boolean } } }) =>
                  chain().unsetMark('link', { extendEmptyMarkRange: true }).run(),
            };
          },
        });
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
          const src = el.getAttribute('data-src') ?? '';
          if (!isBlobImageSrc(src)) return false;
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
  addCommands() {
    const parent = this.parent?.();
    return {
      ...parent,
      setImage: (options) => {
        if (!options?.src || !isBlobImageSrc(options.src)) {
          return () => false;
        }
        return parent?.setImage?.(options) ?? (() => false);
      },
    };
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

const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  atom: true,
  selectable: true,
  isolating: true,
  addAttributes() {
    return {
      raw: { default: '' },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-md-raw-block]',
        getAttrs: (element) => {
          const raw = (element as HTMLElement).getAttribute('data-raw');
          return raw ? { raw } : false;
        },
      },
    ];
  },
  renderHTML({ node }) {
    const raw = String(node.attrs.raw ?? '');
    return [
      'div',
      {
        'data-md-raw-block': '',
        'data-raw': raw,
        contenteditable: 'false',
        class:
          'rounded-md border border-dashed border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-fg-2 whitespace-pre-wrap select-all',
      },
      raw,
    ];
  },
});

const RawInline = Node.create({
  name: 'rawInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      raw: { default: '' },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'span[data-md-raw-inline]',
        getAttrs: (element) => {
          const raw = (element as HTMLElement).getAttribute('data-raw');
          return raw ? { raw } : false;
        },
      },
    ];
  },
  renderHTML({ node }) {
    const raw = String(node.attrs.raw ?? '');
    return [
      'span',
      {
        'data-md-raw-inline': '',
        'data-raw': raw,
        contenteditable: 'false',
        class:
          'inline-block rounded border border-dashed border-border bg-muted/50 px-1 font-mono text-xs text-fg-2 select-all',
      },
      raw,
    ];
  },
});

export function createMarkdownExtensions(extra: Extensions = []): Extensions {
  return [
    MarkdownKit.configure({
      underline: false,
      // Do not append phantom trailing paragraphs that the person never typed.
      trailingNode: false,
      link: {
        openOnClick: false,
        autolink: true,
        // URL paste is handled in pastePlugin.ts via `isAllowedLinkUrl` so ftp:/tel:/etc. can never slip through.
        linkOnPaste: false,
        defaultProtocol: 'https',
        HTMLAttributes: {
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        isAllowedUri: (url) =>
          isAllowedLinkUrl(url) || (isBareLinkAddress(url) && isAllowedLinkUrl(normalizeLinkInput(url) ?? '')),
        shouldAutoLink: (url) =>
          isAllowedLinkUrl(url) || (isBareLinkAddress(url) && isAllowedLinkUrl(normalizeLinkInput(url) ?? '')),
      },
    }),
    TaskList,
    MarkdownTaskItem,
    MarkdownTable,
    TableRow,
    MarkdownTableHeader,
    MarkdownTableCell,
    MarkdownImage,
    RawBlock,
    RawInline,
    SchemaPolicyGuard,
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
