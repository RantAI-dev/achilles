import type { Editor } from '@tiptap/core';
import { useRef, useState } from 'react';

/**
 * A menu or a popover of the toolbar. Opened by pointer, the focus is still in the text and goes back
 * there; opened from the toolbar with the keyboard, it goes back to its button.
 */
export function useReturnToText(editor: Editor, editable: boolean) {
  const [open, setOpen] = useState(false);
  const fromText = useRef(false);
  return {
    open: open && editable,
    setOpen,
    onOpenChange(next: boolean) {
      if (next && !editable) return;
      if (next) fromText.current = editor.view.hasFocus();
      setOpen(next);
    },
    onOpenChangeComplete(next: boolean) {
      if (!next && fromText.current && !editor.isDestroyed) editor.view.focus();
    },
  };
}
