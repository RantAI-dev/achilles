/** The textarea that always holds the focus: keys, typing, input methods and the clipboard. */
import { useCallback, useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react';
import { composedIn, moveCaret, PLACEHOLDER, splitAtComposed, withoutPlaceholder } from './editorText';
import { filterButtonBox, hasFilterButton } from './filterButtons';
import { keyAction, noMemory, type KeyAction, type KeyMemory, type PointState } from './gridKeys';
import { anchorOf, areaOf, growToMerges } from './selection';
import type { Area, GridMenu, Pos, SheetGridProps } from './types';
import type { GridView } from './useGridView';
import { pageSize } from './viewport';

const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'];

export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

/** Idle again: nothing but the selected placeholder. */
function rest(element: HTMLTextAreaElement): void {
  if (element.value !== PLACEHOLDER) element.value = PLACEHOLDER;
  if (document.activeElement === element) element.setSelectionRange(0, PLACEHOLDER.length);
}

function menuTarget(whole: 'rows' | 'cols' | 'all' | null): GridMenu['target'] {
  return whole === 'rows' ? 'row' : whole === 'cols' ? 'col' : whole === 'all' ? 'corner' : 'cells';
}

export function useEditor(latest: RefObject<SheetGridProps>, view: GridView, textarea: RefObject<HTMLTextAreaElement | null>) {
  const state = useRef({
    /** 'typed': begun by typing, so arrows commit. */
    mode: 'present' as 'typed' | 'present',
    /** The text as the parent last had it from us, or we from the parent; null without an edit. */
    sent: null as string | null,
    /** The placeholder may still be in the value of an edit begun from idle. */
    seeded: false,
    composing: false,
    justComposed: false,
    /**
     * The edit ended under the input method, so the rest of its composition belongs to no cell.
     * 'composing' until it says it ended, then 'tail' for Safari's last `input`.
     */
    dropping: false as false | 'composing' | 'tail',
    /** The text the composition began in, and the stretch of it that the composition replaces. */
    base: '',
    from: 0,
    to: 0,
    /** Once the parent has rewritten the text: what lies before and after the composition now. */
    around: null as { head: string; tail: string } | null,
    /** How much of `sent` after `around.head` is the composition itself. */
    held: 0,
    memory: noMemory as KeyMemory,
    /** The cell `memory` belongs to. */
    memoryAt: null as Pos | null,
    point: null as PointState | null,
    /** F2 was pressed while pointing. */
    caret: false,
    released: false,
    /** The last pointer was a finger, so no keyboard opens until something is edited. */
    touch: false,
    wasEditing: false,
  });

  const activeAnchor = useCallback(() => {
    const { source, selection } = latest.current;
    return anchorOf(source.merges, selection.active);
  }, [latest]);

  const applyInputMode = useCallback(() => {
    const element = textarea.current;
    if (!element) return;
    const { readOnly, edit } = latest.current;
    element.inputMode = readOnly || (state.current.touch && !edit) ? 'none' : 'text';
  }, [latest, textarea]);

  /** Puts back what the textarea should hold, after something that is thrown away wrote in it. */
  const settle = useCallback(
    (element: HTMLTextAreaElement) => {
      if (latest.current.edit) element.value = state.current.sent ?? latest.current.edit.text;
      else rest(element);
    },
    [latest],
  );

  /** The textarea's value during a composition, with the parent's rewrites around it. */
  const rewritten = useCallback((value: string) => {
    const now = state.current;
    if (!now.around) return value;
    const { composed } = composedIn(now.base, now.from, now.to, value);
    now.held = composed.length;
    return now.around.head + composed + now.around.tail;
  }, []);

  /** Brings the textarea in line with the parent's edit. */
  useLayoutEffect(() => {
    const element = textarea.current;
    const now = state.current;
    if (!element) return;
    const { edit, pointing } = latest.current;
    if (!pointing || !edit) now.point = null;
    applyInputMode();
    if (!edit) {
      if (now.composing && !now.wasEditing) return;
      const cut = now.composing;
      Object.assign(now, { mode: 'present', sent: null, seeded: false, around: null, wasEditing: false, composing: false, caret: false });
      if (cut) {
        now.dropping = 'composing';
        // Leaving the field makes the input method let go, so that what is typed next is new.
        if (document.activeElement === element) {
          element.blur();
          element.focus({ preventScroll: true });
        }
      }
      // While the input method still holds the value, it is left alone.
      if (now.dropping !== 'composing') rest(element);
      return;
    }
    const arrived = !now.wasEditing;
    now.wasEditing = true;
    if (now.composing) {
      // The input method owns the value: the change waits, and is put around what is reported.
      if (now.sent !== null && edit.text !== now.sent) {
        const typed = composedIn(now.base, now.from, now.to, withoutPlaceholder(element.value));
        const at = now.around?.head.length ?? typed.head.length;
        const length = now.around ? now.held : typed.composed.length;
        const split = splitAtComposed(now.sent, at, at + length, edit.text);
        now.around = split;
        now.held = split.length;
        now.sent = edit.text;
      }
      return;
    }
    if (arrived && now.sent === null) {
      element.value = edit.text;
      element.setSelectionRange(edit.text.length, edit.text.length);
    } else if (edit.text !== now.sent) {
      const caret = moveCaret(element.value, edit.text, element.selectionStart);
      element.value = edit.text;
      element.setSelectionRange(caret, caret);
    }
    now.sent = edit.text;
  });

  const report = useCallback(
    (value: string) => {
      const now = state.current;
      now.point = null;
      if (value === now.sent) return;
      now.sent = value;
      latest.current.onEditText(value);
    },
    [latest],
  );

  const input = useCallback(() => {
    const element = textarea.current;
    const now = state.current;
    if (!element) return;
    if (now.dropping) {
      if (now.dropping === 'tail') settle(element);
      return;
    }
    const { edit, readOnly, onEditStart } = latest.current;
    let value = element.value;
    if (!edit) {
      value = withoutPlaceholder(value);
      if (readOnly || value === '') return rest(element);
      Object.assign(now, { mode: 'typed', sent: value, seeded: false });
      element.value = value;
      const at = activeAnchor();
      onEditStart(at, value);
      view.reveal(at);
      return;
    }
    if (now.seeded) {
      value = withoutPlaceholder(value);
      if (!now.composing) {
        element.value = value;
        now.seeded = false;
      }
    }
    if (now.composing) value = rewritten(value);
    report(value);
    view.reveal(edit.at);
  }, [activeAnchor, latest, report, rewritten, settle, textarea, view]);

  const compositionStart = useCallback(() => {
    const now = state.current;
    const { edit, readOnly, onEditStart } = latest.current;
    if (readOnly) return;
    // A new composition: the one being thrown away is over, said or not.
    if (now.dropping && textarea.current) settle(textarea.current);
    now.dropping = false;
    Object.assign(now, { composing: true, around: null, held: 0 });
    if (edit) {
      const element = textarea.current;
      Object.assign(now, { base: now.sent ?? edit.text, from: element?.selectionStart ?? 0, to: element?.selectionEnd ?? 0 });
      return;
    }
    Object.assign(now, { mode: 'typed', sent: '', base: '', from: 0, to: 0, seeded: true });
    const at = activeAnchor();
    onEditStart(at, '');
    view.reveal(at);
  }, [activeAnchor, latest, settle, textarea, view]);

  const compositionEnd = useCallback(() => {
    const element = textarea.current;
    const now = state.current;
    if (!element || !(now.composing || now.dropping)) return;
    now.composing = false;
    now.justComposed = true;
    // Two turns: Safari's Enter comes in this task or the next.
    const over = () => {
      now.justComposed = false;
      if (now.dropping === 'tail') now.dropping = false;
    };
    window.setTimeout(() => window.setTimeout(over, 0), 0);
    if (now.dropping) {
      now.dropping = 'tail';
      settle(element);
      return;
    }
    const typed = now.seeded ? withoutPlaceholder(element.value) : element.value;
    const value = rewritten(typed);
    now.seeded = false;
    now.around = null;
    if (value !== element.value) {
      const caret = moveCaret(element.value, value, element.selectionStart);
      element.value = value;
      element.setSelectionRange(caret, caret);
    }
    if (latest.current.edit) report(value);
  }, [latest, report, rewritten, settle, textarea]);

  const openMenu = useCallback(() => {
    const { selection, source, onMenu } = latest.current;
    const anchor = anchorOf(source.merges, selection.active);
    view.reveal(anchor);
    const rect = view.rectOf(growToMerges(areaOf(anchor, anchor), source.merges));
    if (rect) onMenu({ x: rect.left, y: rect.bottom, target: menuTarget(selection.whole) });
  }, [latest, view]);

  const openFilter = useCallback(() => {
    const { selection, filter } = latest.current;
    if (!filter) return;
    const { col } = selection.active;
    view.reveal({ row: filter.row, col });
    const box = filterButtonBox(view.viewNow(), filter.row, col);
    if (box) filter.open(col, view.clientBox(box));
  }, [latest, view]);

  const insertLineBreak = useCallback(() => {
    const element = textarea.current;
    if (!element) return;
    const { selectionStart: from, selectionEnd: to, value } = element;
    element.value = `${value.slice(0, from)}\n${value.slice(to)}`;
    element.setSelectionRange(from + 1, from + 1);
    report(element.value);
  }, [report, textarea]);

  const run = useCallback(
    (action: KeyAction) => {
      const now = state.current;
      const props = latest.current;
      switch (action.type) {
        case 'select':
        case 'commit':
          if (action.type === 'commit') props.onEditCommit(action.after);
          now.memory = action.memory;
          now.memoryAt = action.selection.active;
          props.onSelect(action.selection);
          view.reveal(action.reveal);
          break;
        case 'point':
          now.point = action.point;
          props.onPoint(action.area, true);
          view.reveal(action.reveal);
          view.scheduleDraw();
          break;
        case 'edit': {
          now.mode = 'present';
          const at = activeAnchor();
          props.onEditStart(at, action.text);
          view.reveal(at);
          break;
        }
        case 'caretMode':
          if (now.caret || props.pointing) {
            now.caret = !now.caret;
            now.point = null;
            view.scheduleDraw();
          } else now.mode = now.mode === 'typed' ? 'present' : 'typed';
          break;
        case 'cancel':
          props.onEditCancel();
          break;
        case 'newline':
          insertLineBreak();
          break;
        case 'clear':
          props.onClear(action.area);
          break;
        case 'format':
          props.onShortcut(action.name);
          break;
        case 'fill':
          props.fill?.key(action.direction);
          break;
        case 'undo':
          props.onUndo();
          break;
        case 'redo':
          props.onRedo();
          break;
        case 'menu':
          openMenu();
          break;
        case 'filter':
          openFilter();
          break;
      }
    },
    [activeAnchor, insertLineBreak, latest, openFilter, openMenu, view],
  );

  const keyDown = useCallback(
    (event: KeyboardEvent) => {
      const now = state.current;
      if (event.key === 'Enter' && now.justComposed) {
        event.preventDefault();
        return;
      }
      // A key that is not the input method's own: what was being thrown away is over.
      if (now.dropping && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && textarea.current) {
        now.dropping = false;
        settle(textarea.current);
      }
      const { selection, edit, readOnly, pointing, filter } = latest.current;
      // The parent moved the selection, so a remembered row of Tabs is over.
      const { memoryAt } = now;
      if (memoryAt && (memoryAt.row !== selection.active.row || memoryAt.col !== selection.active.col)) now.memory = noMemory;
      const action = keyAction(
        {
          sheet: view.sheet(),
          selection,
          memory: now.memory,
          edit: edit ? { mode: now.mode, at: edit.at, caret: now.caret } : null,
          readOnly,
          filterButton: !!filter && hasFilterButton(filter, selection.active.row, selection.active.col),
          pointing,
          point: now.point,
          released: now.released,
          page: pageSize(view.viewNow()),
          mac: isMac(),
        },
        event.nativeEvent,
      );
      if (action.type === 'release') now.released = true;
      else if (!MODIFIERS.includes(event.key) && !(now.released && event.key === 'Tab')) now.released = false;
      if (action.type === 'ignore' || action.type === 'input') return;
      event.preventDefault();
      run(action);
    },
    [latest, run, settle, textarea, view],
  );

  const clipboard = useCallback(
    (kind: 'copy' | 'cut' | 'paste') => (event: ClipboardEvent) => {
      const { edit, readOnly, onCopy, onCut, onPaste } = latest.current;
      if (edit) return;
      if (kind === 'copy') return onCopy(event.nativeEvent);
      if (!readOnly) (kind === 'cut' ? onCut : onPaste)(event.nativeEvent);
      // Else the textarea takes the pasted text as typing.
      event.preventDefault();
    },
    [latest],
  );

  const focus = useCallback(() => {
    const element = textarea.current;
    if (!element) return;
    applyInputMode();
    element.focus({ preventScroll: true });
    if (!latest.current.edit) element.setSelectionRange(0, PLACEHOLDER.length);
  }, [applyInputMode, latest, textarea]);

  /** Starts an edit of the present content, from a double click or a double tap. */
  const editCell = useCallback(
    (at: Pos) => {
      const element = textarea.current;
      const now = state.current;
      now.mode = 'present';
      if (element && now.touch) {
        // The keyboard only opens for a focus that already asks for it.
        element.inputMode = 'text';
        element.blur();
        element.focus({ preventScroll: true });
      }
      latest.current.onEditStart(at, null);
    },
    [latest, textarea],
  );

  /** A pointer took over: what keys remembered no longer holds. */
  const pointerDown = useCallback((touch: boolean) => {
    Object.assign(state.current, { touch, memory: noMemory, released: false });
  }, []);

  const pointAt = useCallback((point: PointState | null) => {
    state.current.point = point;
  }, []);

  const pointArea = useCallback((): Area | null => {
    const { point } = state.current;
    return point ? growToMerges(areaOf(point.anchor, point.lead), latest.current.source.merges) : null;
  }, [latest]);

  const isTouch = useCallback(() => state.current.touch, []);

  return {
    input, keyDown, compositionStart, compositionEnd, clipboard, focus, editCell, pointerDown, pointAt, pointArea, isTouch,
    applyInputMode,
  };
}

export type Editor = ReturnType<typeof useEditor>;
