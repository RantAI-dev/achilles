// The editor of one text body of a deck: it is bound to the body itself, so what it shows is the
// document's, and it leaves the deck's undo alone.
import { Editor, Extension } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { ySyncPlugin } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { cursorState, sameCursor, type CaretCursor } from '../../docs/carets/cursorState';
import { cursorAt } from '../../docs/carets/positions';
import { cleanDocument } from '../../docs/editor/cleanDocument';
import { fromBinding, OwnChanges } from '../../docs/editor/ownChanges';
import { plainPasteProps } from '../../docs/editor/plainPaste';
import type { BodyPlace, TextRules } from '../model/deckModel';
import { THEME_NAMES } from '../model/styleValues';
import { bodyLimits } from './bodyLimits';
import { cleanBodyAttrs } from './bodyRules';
import { composedText } from './composing';
import { backspace, enter, moveLevel, setAlign, setLineSpacing, setList, setNumbering, setStart, tab, type TextCommand } from './lists';
import { lookKey, lookPlugin, type Look } from './look';
import { clearFormatting, removeLink, setColor, setFont, setLink, setSize, toggle, linkEnd } from './marks';
import { ownPaste } from './paste';
import { peersPlugin, showPeers, type TextPeer } from './peers';
import { bodyExtensions } from './schema';
import type { TextModel } from './textModel';
import { textState, type TextState } from './textState';
import { textSteps } from './textSteps';
import { allKnown } from './unknown';

export type CaretJson = ReturnType<typeof cursorState>['cursor'];

export interface OpenTextOptions {
  model: TextModel;
  place: BodyPlace;
  body: Y.XmlFragment;
  element: Element;
  editable: boolean;
  /** What the text box is called. */
  label: string;
  onCaret?: (caret: CaretJson | null) => void;
  onRefused?: (why: 'length') => void;
  /** The body is gone, or may not be written any more. `text` is `null` when this person had not typed. */
  onLost?: (text: string | null) => void;
  onEscape?: () => void;
  /** The text, the selection or what may be done with them changed. */
  onState?: () => void;
}

const COMMANDS = {
  toggle, setSize, setFont, setColor, setLink, setAlign, setLineSpacing, setList, setNumbering, setStart, moveLevel,
  removeLink: () => removeLink,
  clearFormatting: () => clearFormatting,
};
type Made = typeof COMMANDS;
/** Each answers whether it could do what it was asked. */
export type TextCommands = { readonly [K in keyof Made]: (...args: Parameters<Made[K]>) => boolean };

export interface OpenText {
  readonly editor: Editor;
  readonly commands: TextCommands;
  state(): TextState;
  /** This person changed the text. */
  typed(): boolean;
  setPeers(peers: readonly TextPeer[]): void;
  /** Ends the step for undo; `beforeEnd` may still write. */
  close(beforeEnd?: () => void): void;
  /** Ends without another write and tells `onLost`. */
  lose(): void;
}

/** Tells rules apart by what they give, so that a key press does not style the whole body again. */
const signature = (rules: TextRules) =>
  JSON.stringify([
    Array.from({ length: 9 }, (_, level) => rules.paragraph({ level })),
    THEME_NAMES.map((c) => rules.run({}, { color: { value: { c } } }).color),
    ['+major', '+minor'].map((value) => rules.run({}, { font: { value } }).font),
  ]);

function lookAt(model: TextModel, place: BodyPlace): Look | null {
  const page = model.page(place.page);
  const rules = model.textRules(place);
  if (!page || !rules) return null;
  const element = 'notes' in place ? undefined : page.elements.find(({ id, from }) => id === place.element && from === page.type);
  return { rules, number: page.number, fit: element && 'text' in element ? element.text.fit : 'none' };
}

const keys = (history: TextModel['history'], onEscape: () => void) =>
  Extension.create({
    name: 'slideTextKeys',
    // Before the keys Tiptap brings itself.
    priority: 200,
    addKeyboardShortcuts() {
      const run = (command: TextCommand) => () => command(this.editor.state, this.editor.view.dispatch);
      const step = (way: 'undo' | 'redo') => () => {
        if (this.editor.isEditable) history[way]();
        return true;
      };
      return {
        'Mod-z': step('undo'),
        'Shift-Mod-z': step('redo'),
        'Mod-y': step('redo'),
        'Mod-b': run(toggle('bold')),
        'Mod-i': run(toggle('italic')),
        'Mod-u': run(toggle('underline')),
        'Mod-Shift-x': run(toggle('strike')),
        Enter: run(enter),
        'Shift-Enter': run((state, dispatch) => {
          const marks = state.storedMarks ?? state.selection.$from.marks();
          dispatch?.(state.tr.replaceSelectionWith(state.schema.nodes.hardBreak.create(), false).ensureMarks(marks).scrollIntoView());
          return true;
        }),
        Backspace: run(backspace),
        Tab: run(tab(1)),
        'Shift-Tab': run(tab(-1)),
        Escape: () => {
          onEscape();
          return true;
        },
      };
    },
  });

export function openText(options: OpenTextOptions): OpenText {
  const { model, place, body, element, label, onCaret, onRefused, onLost, onEscape, onState } = options;
  const doc = body.doc!;
  const first = lookAt(model, place)!;
  let shown = { ...first, signature: signature(first.rules) };
  let unknown = !allKnown(body);
  let typed = false;
  let over = false;
  let told: CaretCursor | null = null;

  const bound = Extension.create({
    name: 'slideTextBinding',
    priority: 1000,
    addProseMirrorPlugins: () => [
      ySyncPlugin(body, {
        // Without it the binding deletes from the shared document what it cannot show.
        onInvalidContent: () => void (unknown = true),
      }),
    ],
  });
  const shows = Extension.create({
    name: 'slideTextLook',
    addProseMirrorPlugins: () => [lookPlugin(first), peersPlugin(), composedText(), linkEnd(), ownPaste(), plainPasteProps()],
  });

  const editor = new Editor({
    element,
    extensions: [
      ...bodyExtensions,
      bound,
      textSteps(doc, place),
      OwnChanges,
      bodyLimits(() => onRefused?.('length')),
      cleanDocument(cleanBodyAttrs),
      keys(model.history, () => onEscape?.()),
      shows,
    ],
    editable: options.editable && !unknown,
    enableContentCheck: true,
    onContentError: () => {},
    enableInputRules: false,
    enablePasteRules: false,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
        // Tiptap turns ligatures off, which would break lines elsewhere than the stage does.
        style: 'outline: none; white-space: normal; font-variant-ligatures: normal; font-feature-settings: normal',
      },
    },
    onTransaction({ transaction, appendedTransactions }) {
      if ([transaction, ...appendedTransactions].some((tr) => tr.docChanged && !fromBinding(tr))) typed = true;
    },
  });
  model.history.cut();

  const report = () => {
    const caret = editor.view.hasFocus() ? cursorAt(editor.state) : told;
    if (!caret || (told && sameCursor(told, caret))) return;
    told = caret;
    onCaret?.(cursorState(caret).cursor);
  };
  const changed = () => {
    if (over) return;
    report();
    onState?.();
  };

  const end = () => {
    over = true;
    unsubscribe();
    doc.off('destroy', lose);
    body.unobserveDeep(look);
    editor.destroy();
    if (told) onCaret?.(null);
  };
  function lose() {
    if (over) return;
    const text = typed ? plainText(editor.state) : null;
    end();
    onLost?.(text);
  }

  const look = () => {
    const now = !allKnown(body);
    if (now === unknown) return;
    unknown = now;
    editor.setEditable(options.editable && !unknown, false);
    onState?.();
  };
  const follow = () => {
    if (over) return;
    if (model.body(place) !== body) return lose();
    const next = lookAt(model, place);
    if (!next) return lose();
    const signed = signature(next.rules);
    if (signed === shown.signature && next.number === shown.number && JSON.stringify(next.fit) === JSON.stringify(shown.fit)) return;
    shown = { ...next, signature: signed };
    editor.view.dispatch(editor.state.tr.setMeta(lookKey, next).setMeta('addToHistory', false));
  };
  const unsubscribe = model.subscribe(follow);
  doc.on('destroy', lose);
  body.observeDeep(look);
  editor.on('transaction', changed);
  editor.on('focus', changed);

  const commands = Object.fromEntries(
    Object.entries(COMMANDS).map(([name, make]) => [
      name,
      (...args: never[]) => {
        if (over || !editor.isEditable) return false;
        return (make as (...given: never[]) => TextCommand)(...args)(editor.state, editor.view.dispatch);
      },
    ]),
  ) as unknown as TextCommands;

  return {
    editor,
    commands,
    state: () => textState(editor.state, { editable: !over && editor.isEditable, unknown }),
    typed: () => typed,
    setPeers: (peers) => {
      if (!over) showPeers(editor.view, peers);
    },
    close(beforeEnd) {
      if (over) return;
      beforeEnd?.();
      model.history.cut();
      end();
    },
    lose,
  };
}

export const plainText = ({ doc }: EditorState): string =>
  doc.textBetween(0, doc.content.size, '\n', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : '#'));

