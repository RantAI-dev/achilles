// The small menu of a selected image.
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { Trash2 } from 'lucide-react';
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '../../../../components/ui/button';
import { ownUndoStep } from './imageUploads';

/** The widths a person can choose; the last is that of the paper. */
const WIDTHS = [
  { label: 'Small', width: 240 },
  { label: 'Medium', width: 480 },
  { label: 'Full width', width: 688 },
];

/** Follows whether the editor may be changed, which no transaction reports. */
function useEditable(editor: Editor): boolean {
  return useSyncExternalStore(
    (run) => {
      editor.on('update', run);
      editor.on('transaction', run);
      const observer = new MutationObserver(run);
      observer.observe(editor.view.dom, { attributes: true, attributeFilter: ['contenteditable'] });
      return () => {
        editor.off('update', run);
        editor.off('transaction', run);
        observer.disconnect();
      };
    },
    () => !editor.isDestroyed && editor.isEditable,
  );
}

interface ImageMenuProps {
  editor: Editor;
  getPos: () => number | undefined;
}

export const ImageMenu: React.FC<ImageMenuProps> = ({ editor, getPos }) => {
  const editable = useEditable(editor);
  const [writing, setWriting] = useState<string | null>(null);
  const pos = getPos();
  const node = pos === undefined ? null : editor.state.doc.nodeAt(pos);
  useEffect(() => setWriting(null), [editable]);
  if (!editable || pos === undefined || !node) return null;

  const toText = () => editor.view.dom.focus({ preventScroll: true });
  const change = (attrs: Record<string, unknown>) => {
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
    ownUndoStep(editor);
    editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
    ownUndoStep(editor);
  };
  const resize = (width: number) => {
    // The picture's own size where it has loaded: a ratio of rounded numbers would drift.
    const image = (editor.view.nodeDOM(pos) as HTMLElement | null)?.querySelector('img');
    const own = image?.naturalWidth ? { width: image.naturalWidth, height: image.naturalHeight } : node.attrs;
    const ratio = own.width && own.height ? own.height / own.width : null;
    change({ width, height: ratio === null ? null : Math.min(10_000, Math.max(1, Math.round(width * ratio))) });
  };
  const item = (label: string, run: () => void, pressed?: boolean, icon?: React.ReactNode) => (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-7 px-2 text-xs aria-pressed:bg-accent"
      aria-pressed={pressed}
      aria-label={icon ? label : undefined}
      onClick={run}
    >
      {icon ?? label}
    </Button>
  );

  return (
    <div
      data-image-menu=""
      role="group"
      aria-label="Image options"
      className="absolute top-2 left-2 z-10 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg whitespace-normal"
      // The image stays selected while its menu is used.
      onMouseDown={(event) => {
        if ((event.target as Element).tagName !== 'INPUT') event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        setWriting(null);
        toText();
      }}
    >
      {writing === null ? (
        <>
          {item('Text alternative', () => setWriting((node.attrs.alt as string | null) ?? ''))}
          {WIDTHS.map(({ label, width }) => (
            <React.Fragment key={label}>{item(label, () => resize(width), node.attrs.width === width)}</React.Fragment>
          ))}
          {item(
            'Remove image',
            () => {
              ownUndoStep(editor);
              editor.view.dispatch(editor.state.tr.delete(pos, pos + node.nodeSize));
              toText();
            },
            undefined,
            <Trash2 aria-hidden="true" className="h-4 w-4" />,
          )}
        </>
      ) : (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            change({ alt: writing.trim() || null });
            setWriting(null);
            toText();
          }}
        >
          <input
            autoFocus
            aria-label="Text alternative"
            placeholder="Describe the image"
            value={writing}
            maxLength={1024}
            onChange={(event) => setWriting(event.target.value)}
            className="h-7 w-56 max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          />
          <Button type="submit" size="sm" className="h-7 px-2 text-xs">
            Save
          </Button>
        </form>
      )}
    </div>
  );
};
