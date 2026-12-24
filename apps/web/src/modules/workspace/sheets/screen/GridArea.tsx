/** The grid of the open sheet with what belongs on top of it: reasons, the menu and the resize dialog. */
import { useRef, type ClipboardEvent } from 'react';
import { useFill } from '../fill/useFill';
import { FilterMenu, type ColumnMenu } from '../filter/FilterMenu';
import { gridFilter } from '../filter/gridFilter';
import { SheetGrid } from '../grid/SheetGrid';
import type { GridAxisName, GridMenu } from '../grid/types';
import { CutOutline } from '../paste/CutOutline';
import { Callout } from './Callout';
import { clearContents, toggleStyle } from './cellCommands';
import { CellMenu } from './CellMenu';
import type { Controller } from './controller';
import { fitLines } from './fitLines';
import { holdLines, resizeHeld, type HeldLines } from './heldLines';
import { ResizeDialog } from './ResizeDialog';
import { gridPeers } from './sheetPresence';
import type { SheetEditorProps } from './types';
import { useForSheet } from './useForSheet';

interface GridAreaProps {
  controller: Controller;
  clipboard: SheetEditorProps['clipboard'];
  id: string;
  labelledBy: string;
}

export function GridArea({ controller, clipboard, id, labelledBy }: GridAreaProps) {
  const { editing, readOnly, callout } = controller;
  const within = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useForSheet<GridMenu>(controller);
  const [resizing, setResizing] = useForSheet<GridAxisName>(controller);
  const [column, setColumn] = useForSheet<ColumnMenu>(controller);
  const fill = useFill(controller);
  const moved = useRef(false);
  const dragged = useRef<HeldLines | null>(null);
  const workbook = controller.workbook!;
  const { sheetId } = controller;
  const source = workbook.source(sheetId);
  const name = controller.tabs.find((tab) => tab.id === sheetId)?.name ?? '';
  const selection = controller.selection();
  const edit = editing.edit;
  const problem = edit?.problem ?? (callout?.place === 'cell' ? callout.text : null);
  const marked = clipboard?.marked?.();

  const resize = (axis: GridAxisName, from: number, to: number, size: number | null) => {
    const { actions } = workbook.model;
    const sheet = controller.sheetId;
    controller.run(() => (axis === 'row' ? actions.resizeRows : actions.resizeCols)(sheet, from, to, size), 'cell');
  };
  controller.fit = (axis, from, to) => within.current && fitLines(controller, within.current, axis, from, to);
  /** The grid hands on no cut or paste of a sheet that can only be read, so it is answered here. */
  const refuse = (what: 'cut' | 'paste') => (event: ClipboardEvent) => {
    if (!readOnly || edit || !fromGrid(event.target)) return;
    event.preventDefault();
    clipboard?.refused?.(what);
  };
  const toGrid = () => {
    controller.after.focusGrid = true;
    controller.emit();
  };

  return (
    <div
      ref={within}
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      className="relative min-h-0 flex-1"
      onKeyDownCapture={(event) => {
        if (!edit && fromGrid(event.target)) clipboard?.keyDown?.(event.nativeEvent);
      }}
      onCutCapture={refuse('cut')}
      onPasteCapture={refuse('paste')}
    >
      <SheetGrid
        ref={(handle) => {
          controller.grid = handle;
        }}
        source={source}
        label={`Sheet ${name}`}
        readOnly={readOnly}
        selection={selection}
        onSelect={controller.select}
        edit={editing.gridEdit()}
        onEditStart={editing.start}
        onEditText={(value) => editing.setText(value, caretOf(value))}
        onEditCommit={editing.commitFromGrid}
        onEditCancel={editing.cancel}
        pointing={editing.pointing()}
        onPoint={editing.point}
        peers={gridPeers(controller.peers.values(), controller.view())}
        onClear={(area) => !readOnly && clearContents(controller, area)}
        onResizeStart={(axis, from, to) => {
          dragged.current = holdLines(controller, axis, from, to);
        }}
        onResize={(_axis, _from, _to, size) => !readOnly && dragged.current && resizeHeld(controller, dragged.current, size)}
        onAutoSize={(axis, from, to) => controller.fit(axis, from, to)}
        onMenu={(next) => {
          if (readOnly) return;
          moved.current = false;
          setMenu(next);
        }}
        onCopy={(event) => clipboard?.copy(event)}
        onCut={(event) => clipboard?.cut(event)}
        onPaste={(event) => clipboard?.paste(event)}
        onUndo={controller.undo}
        onRedo={controller.redo}
        onShortcut={(name) => !readOnly && toggleStyle(controller, name)}
        fill={fill}
        filter={gridFilter(controller, setColumn)}
      />
      {marked && <CutOutline controller={controller} area={marked} within={within} />}
      {problem !== null && <Callout text={problem} at={editing.position() ?? selection.active} grid={controller.grid} />}
      {column && <FilterMenu key={column.col} controller={controller} column={column} onClose={() => setColumn(null)} />}
      {menu && (
        <CellMenu
          controller={controller}
          clipboard={clipboard}
          menu={menu}
          onClose={() => setMenu(null)}
          onResize={(axis) => {
            moved.current = true;
            setResizing(axis);
          }}
          returnFocus={() => (moved.current ? false : (within.current?.querySelector<HTMLElement>('[data-grid-scroller] textarea') ?? false))}
        />
      )}
      {resizing && (
        <ResizeDialog
          axis={resizing}
          size={resizing === 'row' ? source.rowSize(selection.area.top) : source.colSize(selection.area.left)}
          onClose={() => {
            setResizing(null);
            toGrid();
          }}
          onGone={(typed) => controller.fieldGone(sheetId, 'new size', typed)}
          onResize={(size) => {
            const { area } = selection;
            setResizing(null);
            if (resizing === 'row') resize('row', area.top, area.bottom, size);
            else resize('col', area.left, area.right, size);
            toGrid();
          }}
        />
      )}
    </div>
  );
}

const fromGrid = (target: EventTarget): boolean => target instanceof Element && !!target.closest('[data-grid-scroller]');

const caretOf = (value: string): number => {
  const field = document.activeElement;
  return field instanceof HTMLTextAreaElement ? field.selectionStart : value.length;
};
