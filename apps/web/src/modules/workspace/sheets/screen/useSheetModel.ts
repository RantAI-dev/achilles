/** The calculation of an editor and one model for each document object the session gives. */
import { useLayoutEffect, useRef } from 'react';
import type * as Y from 'yjs';
import { createCalcClient } from '../calc/calcClient';
import type { CalcPort } from '../calc/protocol';
import { browserClock } from '../calc/startCalcWorker';
import type { CalcClient } from '../calc/types';
import type { Controller } from './controller';
import { Workbook } from './workbook';

/** Lets the page draw between the parts of a very large action. */
const pause = () => new Promise<void>((resolve) => window.setTimeout(resolve, 0));

export function useSheetModel(controller: Controller, doc: Y.Doc | null, startCalc: () => CalcPort): void {
  const calc = useRef<CalcClient | null>(null);
  const start = useRef(startCalc);

  useLayoutEffect(() => {
    const client = createCalcClient({
      startWorker: start.current,
      clock: browserClock,
      snapshot: () => controller.workbook?.state() ?? { book: { order: [], styles: [], names: [] }, sheets: [] },
    });
    calc.current = client;
    return () => {
      calc.current = null;
      client.destroy();
    };
  }, [controller]);

  useLayoutEffect(() => {
    const client = calc.current;
    if (!doc || !client) return;
    const options = {
      editable: () => controller.mayWrite(doc),
      pause,
      onProgress: (done: number, total: number) => {
        controller.progress = { done, total };
        controller.emit();
      },
    };
    const workbook = new Workbook(doc, client, options, (stored, sheet) =>
      controller.text.getSnapshot() === 'ready' ? controller.text.toA1(stored, sheet) : stored,
    );
    controller.attach(workbook);
    client.load();
    return () => {
      controller.detach();
      workbook.destroy();
    };
  }, [controller, doc]);
}
