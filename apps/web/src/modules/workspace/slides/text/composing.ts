// Text from an input method, beside changes of others in the same line.
import { Plugin, TextSelection } from '@tiptap/pm/state';

/**
 * While a text is composed its line is one text node, whatever marks others put on parts of it. The
 * library then takes the line from the first mark on for typed anew, with that mark. Here only the
 * letters that differ are written.
 */
export const composedText = () =>
  new Plugin({
    props: {
      handleTextInput(view, from, to, text, made) {
        if (!view.composing || from === to) return false;
        const { state } = view;
        const before = state.doc.textBetween(from, to);
        if (before.length !== to - from) return false;
        const most = Math.min(before.length, text.length);
        let start = 0;
        while (start < most && before[start] === text[start]) start += 1;
        let end = 0;
        while (end < most - start && before.at(-1 - end) === text.at(-1 - end)) end += 1;
        if (start + end === 0) return false;
        const { selection } = made();
        const tr = state.tr.insertText(text.slice(start, text.length - end), from + start, to - end);
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, selection.anchor, selection.head)).scrollIntoView());
        return true;
      },
    },
  });
