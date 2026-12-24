/** One open sheet document: the grid, the formula bar and the tabs over one model and calculation. */
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type SyntheticEvent } from 'react';
import { useIsPhone } from '../../../../lib/phone';
import { startCalcWorker } from '../calc/startCalcWorker';
import { Controller, type Today } from './controller';
import { formatKeys } from './format/formatKeys';
import { FormatToolbar } from './format/FormatToolbar';
import { FormulaBar } from './FormulaBar';
import { GridArea } from './GridArea';
import { useLeaving } from './leaving';
import { Notices } from './Notices';
import { switchSheet, undoKeys } from './rootKeys';
import { SheetTabs, tabId } from './SheetTabs';
import { SortRangeDialog } from './SortRangeDialog';
import { StatusLine } from './StatusLine';
import type { SheetEditorProps } from './types';
import { usePresence } from './usePresence';
import { useSheetModel } from './useSheetModel';

const now: Today = () => {
  const date = new Date();
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
};

/** Someone who opens a sheet can type at once; on a touch device that would open the keyboard. */
const mayTakeFocus = (): boolean =>
  (document.activeElement === null || document.activeElement === document.body) &&
  !window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;

export function SheetEditor(props: SheetEditorProps) {
  return <OpenSheet key={props.session.assetId} {...props} />;
}

function OpenSheet({ session, text, today = now, startCalc = startCalcWorker, clipboard, filters, leave, onLost }: SheetEditorProps) {
  const [controller] = useState(() => new Controller(session, text, today));
  controller.text = text;
  controller.today = today;
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const status = useSyncExternalStore(text.subscribe, text.getSnapshot);
  const phone = useIsPhone();
  controller.phone = phone;
  controller.filtering = !!filters;
  useSyncExternalStore(controller.signal.subscribe, controller.signal.version);
  // Before the model, so that leaving writes while the workbook is still there.
  useLeaving(controller, leave, onLost);
  useSheetModel(controller, snapshot.doc, startCalc);
  usePresence(controller, session);
  useLayoutEffect(() => clipboard?.open?.(controller), [clipboard, controller]);

  useLayoutEffect(() => {
    if (status === 'ready') controller.editing.textReady();
  }, [controller, status]);

  // A window narrowed to a phone's takes the edit away like a lost right.
  useLayoutEffect(() => controller.editing.sessionChanged(), [controller, phone]);

  // A document that is loaded again brings a new grid, which is not someone opening the sheet.
  const hadGrid = useRef(false);

  // After the grid's own effects: a caret set here is not moved again.
  useLayoutEffect(() => {
    const { edit } = controller.editing;
    const field = document.activeElement;
    if (edit && edit.moveCaret !== null && field instanceof HTMLTextAreaElement) {
      field.setSelectionRange(edit.moveCaret, edit.moveCaret);
      edit.moveCaret = null;
    }
    // While the sheet loads there is no grid: what it should do waits for one.
    if (!controller.grid) return;
    if (!hadGrid.current) {
      hadGrid.current = true;
      if (!phone && mayTakeFocus()) controller.grid.focus();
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
      onCompositionStart={(event) => holdsEdit(event.target) && (controller.editing.composing = true)}
      onCompositionEnd={(event) => holdsEdit(event.target) && controller.editing.compositionEnd()}
      onKeyUp={(event) => noteCaret(controller, event)}
      onMouseUp={(event) => noteCaret(controller, event)}
      onKeyDownCapture={(event) => {
        switchSheet(controller, event);
        formatKeys(controller, event);
      }}
      onKeyDown={(event) => undoKeys(controller, event)}
    >
      <Notices controller={controller} />
      {ready ? (
        <Editor controller={controller} clipboard={clipboard} />
      ) : (
        // A stopped session loads nothing more; its notice says why.
        snapshot.phase !== 'stopped' && (
          <p role="status" className="p-4 text-sm text-muted-foreground">
            Loading sheet
          </p>
        )
      )}
    </div>
  );
}

function Editor({ controller, clipboard }: { controller: Controller; clipboard: SheetEditorProps['clipboard'] }) {
  const prefix = useId();
  return (
    <>
      {!controller.readOnly && <FormatToolbar controller={controller} />}
      <FormulaBar controller={controller} />
      <GridArea controller={controller} clipboard={clipboard} id={`${prefix}-panel`} labelledBy={tabId(prefix, controller.sheetId)} />
      <SheetTabs controller={controller} prefix={prefix} />
      <StatusLine controller={controller} />
      <SortRangeDialog controller={controller} />
    </>
  );
}

/** The cell editor and the formula bar, the only fields with several lines; a name typed elsewhere is not the edit. */
const holdsEdit = (target: EventTarget): boolean => target instanceof HTMLTextAreaElement;

/** The caret also moves without the text changing. */
function noteCaret(controller: Controller, event: SyntheticEvent): void {
  if (event.target instanceof HTMLTextAreaElement) controller.editing.noteCaret(event.target.selectionStart);
}
