import type { RefObject } from 'react';
import { cn } from '../../../../lib/cn';
import { PLACEHOLDER } from './editorText';
import type { Editor } from './useEditor';

interface GridEditorProps {
  editor: Editor;
  textarea: RefObject<HTMLTextAreaElement | null>;
  editing: boolean;
  readOnly: boolean;
  /** The active cell, its text and its state. */
  label: string;
  describedBy: string;
  controls: string;
  activeCell: string;
}

export function GridEditor({ editor, textarea, editing, readOnly, label, describedBy, controls, activeCell }: GridEditorProps) {
  return (
    <textarea
      ref={textarea}
      className={cn(
        'absolute m-0 resize-none overflow-hidden whitespace-pre-wrap break-words border-0 p-0 px-[3px] outline-none',
        editing && 'ring-2 ring-primary',
      )}
      style={{ opacity: 0, pointerEvents: 'none', left: 0, top: 0, width: 1, height: 1 }}
      defaultValue={PLACEHOLDER}
      rows={1}
      readOnly={readOnly}
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      autoCorrect="off"
      aria-label={label}
      aria-describedby={describedBy}
      aria-controls={controls}
      aria-activedescendant={activeCell}
      onFocus={(event) => {
        if (!editing) event.currentTarget.setSelectionRange(0, PLACEHOLDER.length);
      }}
      onInput={editor.input}
      onKeyDown={editor.keyDown}
      onCompositionStart={editor.compositionStart}
      onCompositionEnd={editor.compositionEnd}
      onCopy={editor.clipboard('copy')}
      onCut={editor.clipboard('cut')}
      onPaste={editor.clipboard('paste')}
    />
  );
}
