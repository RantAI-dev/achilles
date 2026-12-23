// The menu at the table that holds the caret: a button above it, which opens a menu, or a sheet on a
// phone.
import type { Editor } from '@tiptap/core';
import { findTable } from '@tiptap/pm/tables';
import { Check, TableProperties } from 'lucide-react';
import React, { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { useIsPhone } from '../../../../lib/phone';
import type { DocPartProps } from '../editor/parts';
import { runChecked, TABLE_ACTIONS, type TableAction } from './tableActions';
import { onOpenTableMenu } from './tablePlugin';
import { evenState } from './wholeTable';

/** The position of the table with the caret, while the person may change it. */
function useCaretTable(editor: Editor, editable: boolean): number | null {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    editor.on('transaction', redraw);
    window.addEventListener('resize', redraw);
    redraw();
    return () => {
      editor.off('transaction', redraw);
      window.removeEventListener('resize', redraw);
    };
  }, [editor]);
  if (!editable || editor.isDestroyed) return null;
  return findTable(editor.state.selection.$from)?.pos ?? null;
}

/** The corner above the table, inside the box that scrolls the text. */
function useCorner(editor: Editor, table: number | null) {
  const ref = useRef<HTMLDivElement>(null);
  const [corner, setCorner] = useState({ top: 0, left: 0 });
  useLayoutEffect(() => {
    const element = table === null ? null : (editor.view.nodeDOM(table) as HTMLElement | null);
    const box = ref.current?.offsetParent ?? ref.current?.parentElement;
    if (!element || !box) return;
    const from = box.getBoundingClientRect();
    const to = element.getBoundingClientRect();
    const top = Math.max(0, to.top - from.top + box.scrollTop - 30);
    const left = Math.max(0, to.left - from.left);
    if (top !== corner.top || left !== corner.left) setCorner({ top, left });
  });
  return { ref, corner };
}

const Label: React.FC<{ action: TableAction; why: string | null; checked?: boolean }> = ({ action, why, checked }) => (
  <>
    <action.icon aria-hidden="true" className="h-4 w-4 shrink-0" />
    <span className="flex-1 text-left">{action.label}</span>
    {why && <span className="text-xs text-muted-foreground">{why}</span>}
    {checked && <Check aria-hidden="true" className="h-4 w-4 shrink-0" />}
  </>
);

export const TableMenu: React.FC<DocPartProps> = ({ editor, snapshot }) => {
  const table = useCaretTable(editor, snapshot.editable && editor.isEditable);
  const { ref, corner } = useCorner(editor, table);
  const phone = useIsPhone();
  const [open, setOpen] = useState(false);
  // An action ends where the person was: in the text.
  const acted = useRef(false);
  useEffect(() => onOpenTableMenu(editor, () => setOpen(true)), [editor]);
  useEffect(() => {
    if (table === null) setOpen(false);
  }, [table]);

  if (table === null) return null;
  // What an entry would do is asked of the table as the command will see it.
  const state = evenState(editor.state);
  const items = TABLE_ACTIONS.map((action) => {
    const why = action.limit?.(state) ?? null;
    return {
      action,
      why,
      disabled: why !== null || !action.command(state),
      checked: action.checked?.(state),
      run: () => {
        acted.current = true;
        setOpen(false);
        runChecked(editor, action.command);
        // With the table gone there is no menu left to report that it closed, and the closing menu
        // moves the focus once more on its way out.
        setTimeout(() => editor.isDestroyed || editor.view.focus());
      },
    };
  });
  const toText = () => {
    if (!acted.current) return;
    acted.current = false;
    editor.view.focus();
  };
  const trigger = (props: React.ComponentProps<typeof Button>) => (
    <Button
      {...props}
      type="button"
      variant="outline"
      size="sm"
      aria-label="Table options"
      className="h-6 gap-1 bg-popover px-2 text-xs"
    >
      <TableProperties aria-hidden="true" className="h-3.5 w-3.5" />
      Table
    </Button>
  );

  return (
    <div ref={ref} className="absolute z-20" style={corner}>
      {phone ? (
        <>
          {trigger({ onMouseDown: (event) => event.preventDefault(), onClick: () => setOpen(true) })}
          <SheetDialog open={open} onOpenChange={setOpen}>
            <SheetDialogContent title="Table options" description="The table with the cursor." closeLabel="Close">
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {items.map(({ action, why, disabled, checked, run }) => (
                  <Button
                    key={action.label}
                    type="button"
                    variant="ghost"
                    className="w-full justify-start gap-2"
                    aria-label={action.label}
                    aria-pressed={checked}
                    disabled={disabled}
                    onClick={run}
                  >
                    <Label action={action} why={why} checked={checked} />
                  </Button>
                ))}
              </div>
            </SheetDialogContent>
          </SheetDialog>
        </>
      ) : (
        <MenuRoot open={open} onOpenChange={setOpen} onOpenChangeComplete={(next) => !next && toText()}>
          <MenuTrigger render={(props) => trigger(props as React.ComponentProps<typeof Button>)} />
          <MenuContent side="bottom" align="start" aria-label="Table options" className="max-h-[var(--available-height)] min-w-56 overflow-y-auto">
            {items.map(({ action, why, disabled, checked, run }) => (
              <MenuItem key={action.label} aria-label={action.label} disabled={disabled} onClick={run}>
                <Label action={action} why={why} checked={checked} />
              </MenuItem>
            ))}
          </MenuContent>
        </MenuRoot>
      )}
    </div>
  );
};
