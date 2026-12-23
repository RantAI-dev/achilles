// Paste is plain text for now, one paragraph a line, and a drop does nothing.
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

/** The paragraphs of a pasted text. One empty line only separates; each further one is kept. */
export function pastedLines(text: string): string[] {
  const lines: string[] = [];
  let empty = 0;
  const keepEmpty = () => {
    for (; empty > 1; empty -= 1) lines.push('');
    empty = 0;
  };
  // A final line break ends the last line; it does not start another.
  for (const line of text.replace(/(\r\n?|\n)$/, '').split(/\r\n?|\n/)) {
    if (line === '') {
      empty += 1;
      continue;
    }
    keepEmpty();
    lines.push(line);
  }
  keepEmpty();
  return lines;
}

function paste(view: EditorView, event: ClipboardEvent, parsed: Slice): boolean {
  // Some browsers hand over no clipboard; the parsed slice then holds the text.
  const text = event.clipboardData
    ? event.clipboardData.getData('text/plain')
    : parsed.content.textBetween(0, parsed.content.size, '\n');
  const { state } = view;
  const { $from } = state.selection;
  const tr = state.tr;

  if ($from.parent.type.spec.code) {
    if (text) tr.insertText(text.replace(/\r\n?/g, '\n'));
  } else {
    const lines = pastedLines(text);
    const marks = state.storedMarks ?? $from.marks();
    const paragraphs = lines.map((line) =>
      state.schema.nodes.paragraph.create(null, line ? state.schema.text(line, marks) : null),
    );
    if (paragraphs.length > 0) tr.replaceSelection(new Slice(Fragment.from(paragraphs), 1, 1));
  }

  if (tr.docChanged) view.dispatch(tr.setMeta('preventAutolink', true).scrollIntoView());
  return true;
}

export function plainPasteProps(): Plugin {
  return new Plugin({
    props: {
      handlePaste: paste,
      // Where ProseMirror finds no position it gives up, and the browser would insert by itself.
      handleDOMEvents: {
        drop: (view, event) => {
          if (event.dataTransfer && view.posAtCoords({ left: event.clientX, top: event.clientY })) return false;
          event.preventDefault();
          return true;
        },
      },
      handleDrop: () => true,
    },
  });
}
