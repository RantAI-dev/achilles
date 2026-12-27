// The editor of one text body of a deck: it is bound to the body itself, so what it shows is the
// document's, and it leaves the deck's undo alone.
import { Editor, Extension } from '@tiptap/core';
import { ySyncPlugin } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { cursorState, sameCursor, type CaretCursor } from '../../docs/carets/cursorState';
import { cursorAt } from '../../docs/carets/positions';
import { cleanDocument } from '../../docs/editor/cleanDocument';
import { composedStep } from '../../docs/editor/composedStep';
import { fromBinding, OwnChanges } from '../../docs/editor/ownChanges';
import { plainPasteProps } from '../../docs/editor/plainPaste';
import type { BodyPlace } from '../model/deckModel';
import { THEME_NAMES } from '../model/styleValues';
import { bodyLimits, type Refusal } from './bodyLimits';
import { cleanBodyAttrs } from './bodyRules';
import { composedText } from './composing';
import { elementAt } from './editing';
import { backspace, enter, moveLevel, setAlign, setLineSpacing, setList, setNumbering, setStart, tab, type TextCommand } from './lists';
import { lookKey, lookPlugin, type Look } from './look';
import { clearFormatting, removeLink, setColor, setFont, setLink, setSize, toggle, typedMarks, linkEnd, type Toggle } from './marks';
import { ownPaste } from './paste';
import { peersPlugin, showPeers, type TextPeer } from './peers';
import { bodyExtensions } from './schema';
import type { TextModel } from './textModel';
import { textState, type TextState } from './textState';
import { textSteps } from './textSteps';
import { tidyMarks } from './tidy';
import { allKnown } from './unknown';

export type CaretJson = ReturnType<typeof cursorState>['cursor'];

export interface TextEvents {
  onCaret?: (caret: CaretJson | null) => void;
  /** `length`: the text would be too long. `pieces`: the change writes too many places of one paragraph. */
  onRefused?: (why: Refusal) => void;
  /** The body is gone, or may not be written any more. `text` is what this person had typed in, else `null`. */
  onLost?: (text: string | null) => void;
}

export interface OpenTextOptions extends TextEvents {
  model: TextModel;
  place: BodyPlace;
  body: Y.XmlFragment;
  element: Element;
  editable: boolean;
  /** What the text box is called. */
  label: string;
  onEscape?: () => void;
  /** The text, the selection or what may be done with them changed. */
  onState?: () => void;
}

const COMMANDS = {
  toggle, setSize, setFont, setColor, setLink, setAlign, setLineSpacing, setList, setNumbering, setStart, moveLevel,
  removeLink: () => removeLink,
  clearFormatting: () => clearFormatting,
};
/** Each answers whether it could do what it was asked. */
export type TextCommands = { readonly [K in keyof typeof COMMANDS]: (...args: Parameters<(typeof COMMANDS)[K]>) => boolean };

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

/** Tells looks apart by what they give, so that a key press does not style the whole body again. */
const signature = ({ rules, number, fit }: Look) =>
  JSON.stringify([
    number, fit,
    Array.from({ length: 9 }, (_, level) => rules.paragraph({ level })),
    THEME_NAMES.map((c) => rules.run({}, { color: { value: { c } } }).color),
    ['+major', '+minor'].map((value) => rules.run({}, { font: { value } }).font),
  ]);

function lookAt(model: TextModel, place: BodyPlace): Look | null {
  const page = model.page(place.page);
  const rules = model.textRules(place);
  if (!page || !rules) return null;
  const element = elementAt(page, place);
  return { rules, number: page.number, fit: element && 'text' in element ? element.text.fit : 'none' };
}

/** A command that changes the text is a step of its own, however quickly the next one follows. */
const ownStep =
  (history: TextModel['history'], command: TextCommand): TextCommand =>
  (state, dispatch) =>
    command(state, dispatch && ((tr) => {
      if (tr.docChanged) history.cut();
      dispatch(tr);
      if (tr.docChanged) history.cut();
    }));

const keys = (history: TextModel['history'], onEscape: () => void) =>
  Extension.create({
    name: 'slideTextKeys',
    // Before the keys Tiptap brings itself.
    priority: 200,
    addKeyboardShortcuts() {
      const run = (command: TextCommand) => () => command(this.editor.state, this.editor.view.dispatch);
      const format = (name: Toggle) => run(ownStep(history, toggle(name)));
      const step = (way: 'undo' | 'redo') => () => {
        if (this.editor.isEditable) history[way]();
        return true;
      };
      return {
        'Mod-z': step('undo'),
        'Shift-Mod-z': step('redo'),
        'Mod-y': step('redo'),
        'Mod-b': format('bold'),
        'Mod-i': format('italic'),
        'Mod-u': format('underline'),
        'Mod-Shift-x': format('strike'),
        Enter: run(enter),
        'Shift-Enter': run((state, dispatch) => {
          dispatch?.(state.tr.replaceSelectionWith(state.schema.nodes.hardBreak.create(), false).ensureMarks(typedMarks(state)).scrollIntoView());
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
  let shown = signature(first);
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
    addProseMirrorPlugins: () => [lookPlugin(first), peersPlugin(), composedText(), composedStep(() => model.history.manager), linkEnd(), ownPaste(), plainPasteProps()],
  });

  const editor = new Editor({
    element,
    extensions: [
      ...bodyExtensions,
      bound,
      ...tidyMarks(body),
      textSteps(doc, place),
      OwnChanges,
      bodyLimits(body, (why) => onRefused?.(why)),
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
        // A text that is read-only is reached by keys too.
        tabindex: '0',
        // Tiptap turns ligatures off, which would break lines elsewhere than the stage does.
        style: 'outline: none; white-space: pre-wrap; font-variant-ligatures: normal; font-feature-settings: normal',
      },
    },
    onTransaction({ transaction }) {
      if (transaction.docChanged && !fromBinding(transaction)) typed = true;
    },
  });
  model.history.cut();

  const report = () => {
    const caret = editor.view.hasFocus() ? cursorAt(editor.state) : told;
    if (!caret || (told && sameCursor(told, caret))) return;
    told = caret;
    // Yjs leaves its own objects in there, which a reader of plain data refuses.
    onCaret?.(JSON.parse(JSON.stringify(cursorState(caret).cursor)) as CaretJson);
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
    const text = typed ? editor.getText({ blockSeparator: '\n' }) : null;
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
    const signed = signature(next);
    if (signed === shown) return;
    shown = signed;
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
        return ownStep(model.history, (make as (...given: never[]) => TextCommand)(...args))(editor.state, editor.view.dispatch);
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
      model.history.cut();
      beforeEnd?.();
      model.history.cut();
      end();
    },
    lose,
  };
}

