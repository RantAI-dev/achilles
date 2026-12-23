/** One open sheet document: the grid, the formula bar and the tabs over one model and calculation. */
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type SyntheticEvent } from 'react';
import { startCalcWorker } from '../calc/startCalcWorker';
import { SheetGrid } from '../grid/SheetGrid';
import { Callout } from './Callout';
import { Controller, type Today } from './controller';
import { FormulaBar } from './FormulaBar';
import { Notices } from './Notices';
import { SheetTabs, tabId } from './SheetTabs';
import type { SheetEditorProps } from './types';
import { useSheetModel } from './useSheetModel';

const now: Today = () => {
  const date = new Date();
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
};

export function SheetEditor(props: SheetEditorProps) {
  return <OpenSheet key={props.session.assetId} {...props} />;
}

const nothing = () => {};

function OpenSheet({ session, text, today = now, startCalc = startCalcWorker, clipboard }: SheetEditorProps) {
  const [controller] = useState(() => new Controller(session, text, today));
  controller.text = text;
  controller.today = today;
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const status = useSyncExternalStore(text.subscribe, text.getSnapshot);
  useSyncExternalStore(controller.signal.subscribe, controller.signal.version);
  useSheetModel(controller, snapshot.doc, startCalc);

  useLayoutEffect(() => {
    if (status !== 'ready' || !controller.workbook) return;
    controller.text.setStructure(controller.workbook.structure());
    controller.emit();
  }, [controller, status]);

  // After the grid's own effects: a caret set here is not moved again.
  useLayoutEffect(() => {
    const { edit } = controller.editing;
    const field = document.activeElement;
    if (edit && edit.moveCaret !== null && field instanceof HTMLTextAreaElement) {
      field.setSelectionRange(edit.moveCaret, edit.moveCaret);
      edit.moveCaret = null;
    }
    const { after } = controller;
    controller.after = {};
    if (after.reveal && controller.workbook) controller.grid?.reveal(controller.selection().active);
    if (after.focusGrid) controller.grid?.focus();
  });

  const root = useRef<HTMLDivElement>(null);
  const ready = snapshot.doc !== null && controller.workbook !== null;

  return (
    <div
      ref={root}
      className="flex h-full min-h-0 w-full flex-col bg-background text-foreground"
      onCompositionStart={() => (controller.editing.composing = true)}
      onCompositionEnd={() => controller.editing.compositionEnd()}
      onKeyUp={(event) => noteCaret(controller, event)}
      onMouseUp={(event) => noteCaret(controller, event)}
      onKeyDownCapture={(event) => switchSheet(controller, event)}
    >
      <Notices controller={controller} />
      {ready ? (
        <Editor controller={controller} clipboard={clipboard} />
      ) : (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          Loading sheet
        </p>
      )}
    </div>
  );
}

function Editor({ controller, clipboard }: { controller: Controller; clipboard: SheetEditorProps['clipboard'] }) {
  const { editing } = controller;
  const prefix = useId();
  const workbook = controller.workbook!;
  const source = workbook.source(controller.sheetId);
  const name = controller.tabs.find((tab) => tab.id === controller.sheetId)?.name ?? '';
  const edit = editing.edit;
  const problem = edit?.problem ?? (controller.callout?.place === 'cell' ? controller.callout.text : null);
  return (
    <>
      <FormulaBar controller={controller} />
      <div role="tabpanel" id={`${prefix}-panel`} aria-labelledby={tabId(prefix, controller.sheetId)} className="relative min-h-0 flex-1">
        <SheetGrid
          ref={(handle) => {
            controller.grid = handle;
          }}
          source={source}
          label={`Sheet ${name}`}
          readOnly={controller.readOnly}
          selection={controller.selection()}
          onSelect={controller.select}
          edit={editing.gridEdit()}
          onEditStart={editing.start}
          onEditText={(value) => editing.setText(value, caretOf(value))}
          onEditCommit={editing.commitFromGrid}
          onEditCancel={editing.cancel}
          pointing={false}
          onPoint={nothing}
          peers={[]}
          onClear={nothing}
          onResize={nothing}
          onAutoSize={nothing}
          onMenu={nothing}
          onCopy={(event) => clipboard?.copy(event)}
          onCut={(event) => clipboard?.cut(event)}
          onPaste={(event) => clipboard?.paste(event)}
          onUndo={controller.undo}
          onRedo={controller.redo}
          onShortcut={nothing}
        />
        {problem !== null && <Callout text={problem} at={editing.position() ?? controller.selection().active} grid={controller.grid} />}
      </div>
      <SheetTabs controller={controller} prefix={prefix} />
    </>
  );
}

const caretOf = (value: string): number => {
  const field = document.activeElement;
  return field instanceof HTMLTextAreaElement ? field.selectionStart : value.length;
};

/** The caret also moves without the text changing. */
function noteCaret(controller: Controller, event: SyntheticEvent): void {
  const { edit } = controller.editing;
  if (edit && event.target instanceof HTMLTextAreaElement) edit.caret = event.target.selectionStart;
}

/** Ctrl+PageUp and PageDown, taken before the grid reads them as moving a page. */
function switchSheet(controller: Controller, event: KeyboardEvent): void {
  if (!event.ctrlKey || (event.key !== 'PageUp' && event.key !== 'PageDown')) return;
  const { tabs, sheetId } = controller;
  const next = tabs[tabs.findIndex((tab) => tab.id === sheetId) + (event.key === 'PageDown' ? 1 : -1)];
  event.preventDefault();
  event.stopPropagation();
  if (!next) return;
  controller.editing.commitAndMove('stay');
  controller.open(next.id);
}
