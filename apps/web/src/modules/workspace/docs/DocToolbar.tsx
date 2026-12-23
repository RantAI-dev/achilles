// The formatting toolbar. It works on the selection the text keeps, and never takes the focus on a press.
import type { Editor } from '@tiptap/core';
import React, { useEffect, useReducer } from 'react';
import { cn } from '../../../lib/cn';
import { BlockTypeMenu } from './BlockTypeMenu';
import { LinkControl } from './LinkControl';
import { BLOCK_ACTIONS, HISTORY_ACTIONS, LIST_ACTIONS, MARK_ACTIONS, shortcutText, type ToolbarAction } from './toolbarActions';
import { ToolbarButton, ToolbarTip } from './ToolbarButton';
import { useKeyboardOverlap } from './useKeyboardOverlap';
import { useToolbarFocus } from './useToolbarFocus';

interface DocToolbarProps {
  editor: Editor;
  editable: boolean;
  /** At the foot of the screen, above the keyboard, instead of above the text. */
  atFoot: boolean;
  /** The buttons of the parts. */
  children?: React.ReactNode;
}

const Actions: React.FC<{ actions: ToolbarAction[]; editor: Editor; editable: boolean }> = ({
  actions,
  editor,
  editable,
}) =>
  actions.map((action) => {
    const enabled = editable && (action.isPossible?.(editor) ?? true);
    return (
      <ToolbarTip key={action.label} label={action.label} shortcut={shortcutText(action.keys)}>
        <ToolbarButton
          label={action.label}
          icon={action.icon}
          aria-pressed={action.isActive?.(editor)}
          aria-disabled={!enabled}
          onClick={() => enabled && action.run(editor)}
        />
      </ToolbarTip>
    );
  });

const Divide = () => <span role="separator" aria-orientation="vertical" className="mx-1 h-5 w-px shrink-0 bg-border" />;

export const DocToolbar: React.FC<DocToolbarProps> = ({ editor, editable, atFoot, children }) => {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const { ref, focus, onFocus, onKeyDown } = useToolbarFocus();
  const overlap = useKeyboardOverlap(ref, atFoot);

  useEffect(() => {
    editor.on('transaction', redraw);
    const text = editor.view.dom;
    const fromText = (event: KeyboardEvent) => {
      if (!event.altKey || event.key !== 'F10') return;
      event.preventDefault();
      focus();
    };
    text.addEventListener('keydown', fromText);
    return () => {
      editor.off('transaction', redraw);
      text.removeEventListener('keydown', fromText);
    };
  }, [editor, focus]);

  const shared = { editor, editable };
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Text formatting"
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      // Capture: an open tooltip takes Escape for itself on the way up.
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || !ref.current?.contains(event.target as Node)) return;
        event.preventDefault();
        editor.view.focus();
      }}
      // The selection goes when the focus does, so a press must not move it. A menu or a popover of
      // the toolbar is drawn elsewhere in the DOM and keeps its own presses.
      onMouseDown={(event) => {
        if (ref.current?.contains(event.target as Node)) event.preventDefault();
      }}
      className={cn(
        'flex shrink-0 items-center gap-0.5 overflow-x-auto bg-background px-2 py-1',
        atFoot ? 'border-t border-border' : 'border-b border-border',
      )}
      style={overlap > 0 ? { marginBottom: overlap } : undefined}
    >
      <Actions actions={HISTORY_ACTIONS} {...shared} />
      <Divide />
      <BlockTypeMenu {...shared} />
      <Divide />
      <Actions actions={MARK_ACTIONS} {...shared} />
      <LinkControl {...shared} />
      <Divide />
      <Actions actions={LIST_ACTIONS} {...shared} />
      <Divide />
      <Actions actions={BLOCK_ACTIONS} {...shared} />
      {children}
    </div>
  );
};
