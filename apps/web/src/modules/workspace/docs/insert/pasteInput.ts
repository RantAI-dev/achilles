// What a paste puts into the document, and what a copy puts on the clipboard. Every paste with HTML
// is decided here; the rest is left to the editor's plain paste.
import type { Editor } from '@tiptap/core';
import { DOMSerializer, Fragment, Node, Slice, type Schema } from '@tiptap/pm/model';
import { Plugin, type EditorState, type Transaction } from '@tiptap/pm/state';
import { handlePaste as pasteCells, isInTable } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { toast } from 'sonner';
import { randomUuid } from '../../../../lib/randomUuid';
import { BLOB_PREFIX } from '../editor/attributeRules';
import { ownUndoStep, uploadsOf, type ImageUploads } from './imageUploads';
import { DOC_LIMITS, limitProblem, TOO_LARGE, utf8Length } from './limits';
import { changePlaces, placeOf } from './pendingPlaces';
import { readHtml, type Pasted } from './readHtml';
import { onEvenTable } from './wholeTable';

export const PASTE_NOT_ADDED = 'The paste was not added.';
export const PICTURE_NOT_COPIED = 'A picture could not be copied here, so only its description was pasted.';
/** Office applications write much more HTML than text; past this it is not worth reading. */
const MAX_HTML_BYTES = 8 * DOC_LIMITS.maxImportBytes;

/** A copied image says which blob it is and where from, never the address it is loaded from. */
function copySerializer(editor: Editor): DOMSerializer {
  const base = DOMSerializer.fromSchema(editor.schema);
  return new DOMSerializer(
    {
      ...base.nodes,
      image: (node) => {
        const { src, alt, title, width, height } = node.attrs as Record<string, string | number | null>;
        const attrs: Record<string, string | number | null> = {
          'data-doc-image': '',
          'data-blob': String(src).slice(BLOB_PREFIX.length),
          'data-source': uploadsOf(editor)?.assetId ?? null,
          alt,
          title,
          width,
          height,
        };
        return ['img', Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== null))];
      },
    },
    base.marks,
  );
}

/** The same blocks, with each image of `lost` as the paragraph of its text alternative. */
function without(schema: Schema, blocks: readonly Node[], lost: ReadonlySet<string>): Node[] {
  return blocks.flatMap((node) => {
    if (node.type === schema.nodes.image) {
      if (!lost.has(String(node.attrs.src).slice(BLOB_PREFIX.length))) return [node];
      const alt = node.attrs.alt as string | null;
      return alt ? [schema.nodes.paragraph.create(null, schema.text(alt))] : [];
    }
    if (node.isTextblock || node.isLeaf) return [node];
    const inside = without(schema, node.content.content, lost);
    // A quote that held only the picture still is one.
    return [node.copy(Fragment.from(inside.length > 0 ? inside : [schema.nodes.paragraph.create()]))];
  });
}

/** Only paragraphs join the text they land in; another editor's single block of text does too. */
function sliceOf(blocks: readonly Node[], fromEditor: boolean): Slice {
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  const single = fromEditor && blocks.length === 1 && first.isTextblock;
  const open = (node: Node) => (single || node.type.name === 'paragraph' ? 1 : 0);
  return new Slice(Fragment.from(blocks), open(first), open(last));
}

/** Cells pasted into a table fill its cells; null when this is not such a paste. */
function intoCells(state: EditorState, slice: Slice): Transaction | null {
  if (!isInTable(state)) return null;
  let made: Transaction | null = null;
  onEvenTable((even, dispatch) => pasteCells({ state: even, dispatch } as unknown as EditorView, null as never, slice))(
    state,
    (tr) => void (made = tr),
  );
  return made;
}

/** Dispatches `tr` as one undo step of its own, unless it would pass a limit. */
function commit(editor: Editor, tr: Transaction): void {
  const problem = limitProblem(editor.state.doc, tr.doc);
  if (problem) return void toast.error(problem);
  // As after inserting one: a paragraph to type in below a table or a picture at the very end.
  if (['table', 'image', 'horizontalRule'].includes(tr.doc.lastChild!.type.name)) {
    tr.insert(tr.doc.content.size, editor.schema.nodes.paragraph.create());
  }
  ownUndoStep(editor);
  editor.view.dispatch(tr.setMeta('preventAutolink', true).setMeta('uiEvent', 'paste').scrollIntoView());
  ownUndoStep(editor);
}

/** A paste with pictures of other documents waits until they are registered here. */
async function copyIn(editor: Editor, uploads: ImageUploads, pasted: Pasted, foreign: [string, string][]) {
  const ids = [randomUuid(), randomUuid()];
  const { from, to } = editor.state.selection;
  const add = [from, to].map((pos, i) => ({ id: ids[i], pos, silent: true }));
  editor.view.dispatch(changePlaces(editor.state.tr, { add }));
  const lost = await uploads.adopt(foreign);
  if (!uploads.canInsert()) {
    if (!editor.isDestroyed) editor.view.dispatch(changePlaces(editor.state.tr, { remove: ids }));
    return void toast.error(PASTE_NOT_ADDED);
  }
  const { state } = editor;
  const start = placeOf(state, ids[0]) ?? state.selection.from;
  const end = Math.max(start, placeOf(state, ids[1]) ?? start);
  if (lost.size > 0) toast.error(PICTURE_NOT_COPIED);
  const blocks = without(state.schema, pasted.blocks, lost);
  if (blocks.length > 0) {
    commit(editor, changePlaces(state.tr.replaceRange(start, end, sliceOf(blocks, pasted.fromEditor)), { remove: ids }));
  }
  if (!editor.isDestroyed) editor.view.dispatch(changePlaces(editor.state.tr, { remove: ids }));
}

function paste(editor: Editor, view: EditorView, html: string): boolean {
  const { state } = view;
  if (html.length > MAX_HTML_BYTES) {
    toast.error(TOO_LARGE);
    return true;
  }
  const { $from } = state.selection;
  const inside = $from.parent.isTextblock ? $from.depth - 1 : $from.depth;
  const pasted = readHtml(state.schema, html, Math.max(1, DOC_LIMITS.maxDepth - inside));
  // Nothing to keep: the text of the clipboard may then be the address of a picture.
  if (pasted.blocks.length === 0) return pasted.pictured;
  if (utf8Length(JSON.stringify(pasted.blocks)) > DOC_LIMITS.maxImportBytes) {
    toast.error(TOO_LARGE);
    return true;
  }

  const uploads = uploadsOf(editor);
  const foreign: [string, string][] = [];
  const lost = new Set<string>();
  for (const [blob, source] of pasted.images) {
    if (!uploads || source === null) lost.add(blob);
    else if (source !== uploads.assetId) foreign.push([blob, source]);
  }
  if (lost.size > 0) pasted.blocks = without(state.schema, pasted.blocks, lost);
  if (foreign.length > 0) void copyIn(editor, uploads!, pasted, foreign);
  else if (pasted.blocks.length > 0) {
    const slice = sliceOf(pasted.blocks, pasted.fromEditor);
    commit(editor, intoCells(state, slice) ?? state.tr.replaceSelection(slice));
  }
  return true;
}

export function pasteInput(editor: Editor): Plugin {
  // Ctrl+Shift+V: ProseMirror then asks for the text alone, and says so here.
  let plain = false;
  return new Plugin({
    props: {
      transformPastedText(text, asPlain) {
        plain = asPlain;
        return text;
      },
      // ProseMirror would read the HTML itself, with `innerHTML`; it gets nothing to read.
      transformPastedHTML() {
        plain = false;
        return '';
      },
      clipboardSerializer: copySerializer(editor),
      handlePaste(view, event) {
        const data = event.clipboardData;
        const html = data?.getData('text/html');
        const asPlain = plain;
        plain = false;
        if (!html || asPlain || view.state.selection.$from.parent.type.spec.code) return false;
        // A picture copied from a page arrives as a file beside its HTML: the images part takes it.
        if (data!.files.length > 0 && data!.getData('text/plain').trim() === '') return false;
        return paste(editor, view, html);
      },
    },
  });
}
