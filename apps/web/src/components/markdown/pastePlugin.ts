// Paste and drop handling for MarkdownEditor:
// - Image files (paste or drop) route to MarkdownUploadManager.
// - Pasting inside a code block stays plain text.
// - Plain text starting a Mermaid diagram becomes a mermaid code block.
// - Plain text containing Markdown syntax is parsed as Markdown.
// - Pasted HTML keeps only supported elements and drops remote images while preserving alt text.
import { Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import {
  looksLikeMarkdown,
  looksLikeMermaid,
  parseHtmlToDoc,
  parseMarkdownToDoc,
  sanitizePastedHtml,
} from './parse';
import type { MarkdownUploadManager } from './uploadManager';
import { isAllowedLinkUrl } from './urlPolicy';

const pastePluginKey = new PluginKey('markdownEditorPaste');

function isInsideCodeBlock(view: EditorView): boolean {
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === 'codeBlock') return true;
  }
  return false;
}

function extractFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.files && data.files.length > 0) {
    for (const file of Array.from(data.files)) files.push(file);
  } else if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  return files;
}

/** True if pasted HTML contains actual rich structure or internal image/raw markers. */
function htmlHasRichStructure(html: string): boolean {
  return /<(?:h[1-6]|strong|b|em|i|s|del|strike|ul|ol|li|blockquote|table|tr|th|td|a|img|hr|code|pre)\b|data-md-(?:img|raw-block|raw-inline)/i.test(
    html,
  );
}

function insertDocAsSlice(view: EditorView, doc: ReturnType<typeof parseMarkdownToDoc>): void {
  const { state } = view;
  const openDepth = doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' ? 1 : 0;
  const slice = new Slice(doc.content, openDepth, openDepth);
  view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
}

export function createMarkdownPastePlugin(uploads: MarkdownUploadManager): Plugin {
  return new Plugin({
    key: pastePluginKey,
    props: {
      handleDrop(view, event, _slice, moved) {
        if (moved || !view.editable) return false;
        const files = extractFiles(event.dataTransfer);
        if (files.length === 0) return false;
        event.preventDefault();
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        uploads.add(files, coords?.pos ?? view.state.selection.to);
        return true;
      },

      handlePaste(view, event) {
        if (!view.editable) return false;
        const clipboard = event.clipboardData;
        if (!clipboard) return false;

        // 1. Pasted files (e.g. screenshot from clipboard) -> upload manager.
        const files = extractFiles(clipboard);
        if (files.length > 0) {
          event.preventDefault();
          uploads.add(files, view.state.selection.to);
          return true;
        }

        const plain = clipboard.getData('text/plain');
        const html = clipboard.getData('text/html');

        // 2. Inside a code block, every paste stays raw text.
        if (isInsideCodeBlock(view)) {
          if (!plain) return false;
          event.preventDefault();
          view.dispatch(view.state.tr.insertText(plain).scrollIntoView());
          return true;
        }

        // 3. Pasted rich HTML -> keep only supported elements and drop remote images keeping alt text.
        if (html && html.trim().length > 0 && htmlHasRichStructure(html)) {
          event.preventDefault();
          const sanitized = sanitizePastedHtml(html);
          const doc = parseHtmlToDoc(sanitized, view.state.schema, { pasted: true });
          insertDocAsSlice(view, doc);
          return true;
        }

        if (!plain) return false;

        // 4. Plain text starting a Mermaid diagram -> insert mermaid codeBlock.
        if (looksLikeMermaid(plain)) {
          event.preventDefault();
          const { schema } = view.state;
          const code = plain.replace(/\r\n/g, '\n').replace(/\n$/, '');
          const node = schema.nodes.codeBlock.create(
            { language: 'mermaid' },
            code ? schema.text(code) : undefined,
          );
          view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
          return true;
        }

        // 5. Plain pasted URL -> link (either wrap selection or insert linked address).
        const trimmed = plain.trim();
        if (!/\s/.test(trimmed) && isAllowedLinkUrl(trimmed)) {
          event.preventDefault();
          const { state } = view;
          const linkMark = state.schema.marks.link.create({ href: trimmed });
          if (!state.selection.empty) {
            const tr = state.tr.addMark(state.selection.from, state.selection.to, linkMark).scrollIntoView();
            view.dispatch(tr);
          } else {
            const textNode = state.schema.text(trimmed, [linkMark]);
            view.dispatch(state.tr.replaceSelectionWith(textNode, false).scrollIntoView());
          }
          return true;
        }

        // 6. Plain text with Markdown syntax -> parse as Markdown.
        if (looksLikeMarkdown(plain)) {
          event.preventDefault();
          const doc = parseMarkdownToDoc(plain.replace(/\r\n/g, '\n'), view.state.schema);
          insertDocAsSlice(view, doc);
          return true;
        }

        // 7. Never fall through to TipTap's default HTML paste handler when raw HTML is on the clipboard.
        if (html && html.trim().length > 0) {
          event.preventDefault();
          const sanitized = sanitizePastedHtml(html);
          const doc = parseHtmlToDoc(sanitized, view.state.schema, { pasted: true });
          insertDocAsSlice(view, doc);
          return true;
        }

        return false;
      },
    },
  });
}
