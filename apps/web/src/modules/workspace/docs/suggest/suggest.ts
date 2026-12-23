// A list under what is being typed: when it is open, who takes its keys, and what other people's
// changes do to it. Each list is one `createSuggest`; of all of them, one at most is open.
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';

export interface Suggestion {
  /** The character that opened the list. */
  from: number;
  /** The caret. */
  to: number;
  query: string;
}

export interface SuggestSpec {
  name: string;
  /** What is being typed at the caret, or null where no list belongs. */
  find(state: EditorState, editor: Editor): Suggestion | null;
  /** Whether this typed change may open the list; any typed change may without it. */
  opens?(tr: Transaction, found: Suggestion): boolean;
}

interface Suggesting {
  open: Suggestion | null;
  /** Where Escape closed the list: it stays closed for that character. */
  closed: readonly number[];
  /** The character typed by an input method that still composes: the list may open when it is done. */
  composed: number | null;
}

type Meta = 'escape' | 'hide' | 'look';

/** Where the list's characters stand in the shared document, taken before somebody else changes it. */
interface Shared {
  open: Y.RelativePosition | null;
  closed: Y.RelativePosition[];
}

/** Text this person typed: a paste, a drop, an undo or somebody else's change opens no list. */
const typedHere = (tr: Transaction) =>
  tr.docChanged &&
  !tr.getMeta(ySyncPluginKey) &&
  !tr.getMeta('paste') &&
  // The app's own paste (editor/plainPaste.ts) says it is one only by this.
  !tr.getMeta('preventAutolink') &&
  !['paste', 'drop'].includes(tr.getMeta('uiEvent'));

/** Another list whose character is nearer the caret wins. */
const outdone = (state: EditorState, own: Plugin, found: Suggestion) =>
  state.plugins.some((other) => other !== own && (other.spec.typedAt?.(state)?.from ?? -1) > found.from);

export function createSuggest({ name, find, opens }: SuggestSpec) {
  const key = new PluginKey<Suggesting>(name);
  /** Who takes the keys while the list is shown. */
  const keys = new WeakMap<Editor, (event: KeyboardEvent) => boolean>();

  const set = (editor: Editor, meta: Meta) => {
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(key, meta));
  };

  function plugin(editor: Editor): Plugin<Suggesting> {
    let shared: Shared | null = null;
    const own: Plugin<Suggesting> = new Plugin<Suggesting>({
      key,
      typedAt: (state: EditorState) => find(state, editor),
      state: {
        init: () => ({ open: null, closed: [], composed: null }),
        apply(tr, value, old, state) {
          const meta = tr.getMeta(key) as Meta | undefined;
          if (meta === 'hide') return { ...value, open: null };
          if (meta === 'escape') {
            return value.open ? { ...value, open: null, closed: [...value.closed, value.open.from] } : value;
          }
          if (!meta && !tr.docChanged && !tr.selectionSet) return value;
          let found = find(state, editor);
          if (found && outdone(state, own, found)) found = null;
          let kept = value.open;
          let composed = value.composed === null ? null : tr.mapping.map(value.composed);
          let closed: readonly number[];
          if (tr.docChanged && tr.getMeta(ySyncPluginKey)?.isChangeOrigin) {
            // Somebody else's change (or an undo) writes the whole document anew, so positions are
            // found again by the shared items they stood at.
            const sync = ySyncPluginKey.getState(old)!;
            const resolve = (at: Y.RelativePosition) => {
              const after = relativePositionToAbsolutePosition(sync.doc, sync.type, at, sync.binding.mapping);
              return after === null ? null : after - 1;
            };
            closed = (shared?.closed ?? []).map(resolve).filter((at) => at !== null);
            const same = shared?.open && found && resolve(shared.open) === found.from && kept?.query === found.query;
            // Anything else at the caret may be text that somebody else typed.
            if (!same) kept = null;
            composed = null;
          } else {
            closed = value.closed.flatMap((at) => {
              const next = tr.mapping.mapResult(at, 1);
              return next.deletedAfter ? [] : [next.pos];
            });
          }
          const typed = !!found && typedHere(tr) && (opens?.(tr, found) ?? true);
          // An input method that composes opens nothing.
          if (typed && editor.view.composing) composed = found!.from;
          const may = meta === 'look' ? found?.from === composed : typed && !editor.view.composing;
          const open = found && !closed.includes(found.from) && (kept || may) ? found : null;
          return { open, closed, composed: meta === 'look' ? null : composed };
        },
      },
      view(view) {
        const sync = ySyncPluginKey.getState(view.state);
        if (!sync?.doc) return {};
        const remember = (transaction: Y.Transaction) => {
          // What is typed here is written by the binding, whose positions are not settled then.
          if (transaction.origin === ySyncPluginKey) return;
          const { open, closed } = key.getState(view.state)!;
          // The position after the character: it holds on to the character itself, not to what is before.
          const at = (pos: number): Y.RelativePosition =>
            absolutePositionToRelativePosition(pos + 1, sync.type, ySyncPluginKey.getState(view.state)!.binding.mapping);
          shared = { open: open && at(open.from), closed: closed.map(at) };
        };
        sync.doc.on('beforeTransaction', remember);
        return { destroy: () => sync.doc.off('beforeTransaction', remember) };
      },
      props: {
        handleDOMEvents: {
          // Here and not `handleKeyDown`: the screen's own Tab handling answers at this level.
          keydown(view, event) {
            if (!key.getState(view.state)?.open) return false;
            if (view.composing || event.isComposing || event.keyCode === 229) return false;
            if (!keys.get(editor)?.(event)) return false;
            event.preventDefault();
            return true;
          },
          compositionend(view) {
            // ProseMirror ends its own composition a moment later.
            setTimeout(() => {
              if (!view.isDestroyed) set(editor, 'look');
            }, 50);
            return false;
          },
          blur(view) {
            // Not at once: a blur may come while the view is being drawn.
            setTimeout(() => {
              if (!view.isDestroyed && !view.hasFocus() && key.getState(view.state)?.open) set(editor, 'hide');
            });
            return false;
          },
        },
      },
    });
    return own;
  }

  return {
    keys,
    extension: Extension.create({
      name,
      // Its keys come before those of lists and tables.
      priority: 1001,
      addProseMirrorPlugins() {
        return [plugin(this.editor)];
      },
    }),
    /** What is open at this moment, or null. */
    openIn: (editor: Editor): Suggestion | null => (!editor.isDestroyed && key.getState(editor.state)?.open) || null,
    escape: (editor: Editor) => set(editor, 'escape'),
  };
}

export type Suggest = ReturnType<typeof createSuggest>;
