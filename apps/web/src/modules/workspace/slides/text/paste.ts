// A paste keeps its formatting only when it was copied here. Anything else comes as plain text, one
// paragraph a line, as in Docs.
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { pastedLines } from '../../docs/editor/plainPaste';
import { typedMarks } from './marks';
import { OWN } from './schema';

function paste(view: EditorView, event: ClipboardEvent, parsed: Slice): boolean {
  const { clipboardData } = event;
  // Some browsers hand over no clipboard; the plain paste of Docs reads the slice then.
  if (!clipboardData) return false;
  const { state } = view;
  let slice = parsed;
  if (!clipboardData.getData('text/html').includes(`${OWN}="`)) {
    const { attrs } = state.selection.$from.parent;
    const paragraphs = pastedLines(clipboardData.getData('text/plain')).map((line) =>
      state.schema.nodes.paragraph.create(attrs, line ? state.schema.text(line, typedMarks(state)) : null),
    );
    if (paragraphs.length === 0) return true;
    slice = new Slice(Fragment.from(paragraphs), 1, 1);
  }
  view.dispatch(state.tr.replaceSelection(slice).setMeta('paste', true).scrollIntoView());
  return true;
}

export const ownPaste = () => new Plugin({ props: { handlePaste: paste } });
