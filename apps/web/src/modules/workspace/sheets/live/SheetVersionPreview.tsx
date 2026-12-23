// One version of a sheet, for reading only: the grid of the editor over a model and a calculation of
// its own, made from the version's bytes. It opens no socket. A lazy chunk: yjs loads with it.
import React, { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import * as Y from 'yjs';
import { cn } from '../../../../lib/cn';
import { createCalcClient } from '../calc/calcClient';
import type { CalcPort } from '../calc/protocol';
import { browserClock, startCalcWorker } from '../calc/startCalcWorker';
import type { CalcClient } from '../calc/types';
import { SheetGrid } from '../grid/SheetGrid';
import { anchorOf, selectCell } from '../grid/selection';
import type { GridSelection, GridSurface } from '../grid/types';
import { contentOf, writtenFormula } from '../screen/cellContent';
import { selectionName } from '../screen/cellNames';
import type { SheetText } from '../screen/types';
import { Workbook } from '../screen/workbook';
import { createSheetText } from './sheetText';

export const CANNOT_SHOW = "This version can't be shown here. You can still restore it.";

interface SheetVersionPreviewProps {
  /** The version's content as one Yjs v1 update. */
  state: Uint8Array;
  /** The sheet open in the editor, opened here too when the version has it. */
  openSheet?: string;
  /** For tests, as for the editor and its grid. */
  startCalc?: () => CalcPort;
  createText?: () => SheetText;
  surface?: GridSurface;
}

interface Opened {
  workbook: Workbook;
  close(): void;
}

/** Null for bytes that are no sheet. An empty version reads as an empty sheet. */
function open(state: Uint8Array, startCalc: () => CalcPort, text: SheetText): Opened | null {
  const doc = new Y.Doc();
  let calc: CalcClient | undefined;
  let workbook: Workbook | undefined;
  const close = () => {
    workbook?.destroy();
    calc?.destroy();
    doc.destroy();
  };
  try {
    Y.applyUpdate(doc, state);
    // An update whose base is missing applies to nothing, and would read as an empty sheet.
    if (!doc.store.pendingStructs && !doc.store.pendingDs) {
      calc = createCalcClient({ startWorker: startCalc, clock: browserClock, snapshot: () => workbook!.state() });
      workbook = new Workbook(doc, calc, { editable: () => false }, (stored, sheet) => writtenFormula(text, stored, sheet));
      // A version whose sheets are all hidden has nothing to show.
      if (workbook.model.sheets().length > 0) {
        text.setStructure(workbook.structure());
        calc.load();
        return { workbook, close };
      }
    }
  } catch (error) {
    console.error('A version of a sheet could not be read', error);
  }
  close();
  return null;
}

const SheetVersionPreview: React.FC<SheetVersionPreviewProps> = ({
  state,
  openSheet,
  startCalc = startCalcWorker,
  createText = createSheetText,
  surface,
}) => {
  const [text] = useState<SheetText>(createText);
  const start = useRef(startCalc);
  const [read, setRead] = useState<{ state: Uint8Array; opened: Opened | null } | null>(null);
  useSyncExternalStore(text.subscribe, text.getSnapshot);

  useLayoutEffect(() => {
    const opened = open(state, start.current, text);
    setRead({ state, opened });
    return () => opened?.close();
  }, [state, text]);

  if (read?.state !== state) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading version…
      </p>
    );
  }
  if (!read.opened) return <p role="alert">{CANNOT_SHOW}</p>;
  return <Version workbook={read.opened.workbook} openSheet={openSheet} text={text} surface={surface} />;
};

interface VersionProps {
  workbook: Workbook;
  openSheet: string | undefined;
  text: SheetText;
  surface: GridSurface | undefined;
}

const nothing = () => {};

function Version({ workbook, openSheet, text, surface }: VersionProps) {
  const { model } = workbook;
  const names = text.shownNames?.();
  const tabs = model.sheets().map((tab) => ({ ...tab, name: names?.get(tab.id) ?? tab.name }));
  const [chosen, setChosen] = useState(openSheet);
  const sheetId = tabs.find((tab) => tab.id === chosen)?.id ?? tabs[0]?.id ?? model.raw.order[0];
  const view = model.view(sheetId);
  const [selections, setSelections] = useState<Record<string, GridSelection>>({});
  const home = useMemo(() => selectCell(view.merges, { row: 1, col: 1 }), [view.merges]);
  const selection = selections[sheetId] ?? home;
  const active = anchorOf(view.merges, selection.active);
  const content = contentOf(model, view, active.row, active.col, text);
  const prefix = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  const tabKey = (event: KeyboardEvent, index: number) => {
    const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length].id;
    setChosen(next);
    buttons.current.get(next)?.focus();
  };

  return (
    <div className="flex h-full min-h-64 flex-col gap-2">
      <div role="group" aria-label="Selected cell" className="flex shrink-0 items-start gap-3 text-sm">
        <span className="shrink-0 font-medium tabular-nums text-foreground">{selectionName(view, selection)}</span>
        {content === null ? (
          <span className="text-muted-foreground">Formulas cannot be shown now</span>
        ) : (
          <span className="max-h-16 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap font-mono text-foreground [overflow-wrap:anywhere]">
            {content}
          </span>
        )}
      </div>
      <div
        role="tabpanel"
        id={`${prefix}-panel`}
        aria-labelledby={`${prefix}-${sheetId}`}
        className="relative min-h-0 flex-1 overflow-hidden rounded-md border border-border"
        // Escape in the grid lets go of it, and must not also close the panel around it.
        onKeyDown={(event) => event.key === 'Escape' && event.stopPropagation()}
      >
        <SheetGrid
          source={workbook.source(sheetId)}
          label={`Sheet ${tabs.find((tab) => tab.id === sheetId)?.name ?? ''}`}
          readOnly
          surface={surface}
          selection={selection}
          onSelect={(next) => setSelections((held) => ({ ...held, [sheetId]: next }))}
          edit={null}
          pointing={false}
          peers={[]}
          onEditStart={nothing}
          onEditText={nothing}
          onEditCommit={nothing}
          onEditCancel={nothing}
          onPoint={nothing}
          onClear={nothing}
          onResize={nothing}
          onAutoSize={nothing}
          onMenu={nothing}
          onCopy={nothing}
          onCut={nothing}
          onPaste={nothing}
          onUndo={nothing}
          onRedo={nothing}
          onShortcut={nothing}
        />
      </div>
      <div role="tablist" aria-label="Sheets" className="flex shrink-0 items-center gap-1 overflow-x-auto">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(element) => {
              if (element) buttons.current.set(tab.id, element);
              else buttons.current.delete(tab.id);
            }}
            id={`${prefix}-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={tab.id === sheetId}
            aria-controls={`${prefix}-panel`}
            tabIndex={tab.id === sheetId ? 0 : -1}
            className={cn(
              'cursor-pointer whitespace-nowrap rounded-md border-b-2 border-transparent px-3 py-1 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              tab.id === sheetId && 'bg-secondary font-medium text-foreground',
            )}
            style={tab.color ? { borderBottomColor: tab.color } : undefined}
            onClick={() => setChosen(tab.id)}
            onKeyDown={(event) => tabKey(event, index)}
          >
            {tab.name}
          </button>
        ))}
      </div>
    </div>
  );
}

export default SheetVersionPreview;
