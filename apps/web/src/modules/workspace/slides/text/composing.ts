// Text from an input method, beside changes of others in the same line.
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { sameEnds } from './places';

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
        const [start, end] = sameEnds(before, text);
        if (start + end === 0) return false;
        const { selection } = made();
        const tr = state.tr.insertText(text.slice(start, text.length - end), from + start, to - end);
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, selection.anchor, selection.head)).scrollIntoView());
        return true;
      },
    },
  });
