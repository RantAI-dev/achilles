/** The line at the foot: what the selected numbers make, and what is not going as usual. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button } from '../../../../components/ui/button';
import { FORMULAS_UNAVAILABLE } from './cellContent';
import type { Controller } from './controller';
import { selectedSummary } from './selectedSummary';

/** A calculation shorter than this is not worth a word. */
const MOMENT_MS = 500;

function useSlow(busy: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), MOMENT_MS);
    return () => window.clearTimeout(timer);
  }, [busy]);
  return busy && slow;
}

function formatter(locale: string | undefined): (value: number) => string {
  const options = { maximumFractionDigits: 6 };
  try {
    return new Intl.NumberFormat(locale, options).format;
  } catch {
    return new Intl.NumberFormat(undefined, options).format;
  }
}

export function StatusLine({ controller }: { controller: Controller }) {
  const { calc, model } = controller.workbook!;
  const calculation = useSyncExternalStore(calc.subscribe, calc.getSnapshot);
  const { status } = calculation;
  const calculating = useSlow(status === 'loading' || status === 'calculating');
  const { area } = controller.selection();
  const several = area.top !== area.bottom || area.left !== area.right;
  const { sheetId, changes } = controller;
  // Not on every keystroke of an edit: the selection may hold very many cells.
  const summary = useMemo(
    () => (several ? selectedSummary(model, calc, sheetId, area) : null),
    [model, calc, calculation, sheetId, area, changes],
  );
  const number = formatter(model.raw.locale);
  const { progress } = controller;
  const noFormulas = controller.text.getSnapshot() === 'failed';

  return (
    <div role="group" aria-label="Status" className="flex min-h-7 flex-wrap items-center gap-x-4 border-t border-border px-3 text-xs text-muted-foreground">
      <span role="status" className="flex flex-wrap items-center gap-x-4">
        {progress && (
          <span className="flex items-center gap-2">
            <progress aria-label="Writing the change" className="h-1.5 w-32" max={progress.total || undefined} value={progress.total ? progress.done : undefined} />
            Writing the change
          </span>
        )}
        {calculating && <span>Calculating</span>}
        {status === 'failed' && (
          <span className="flex items-center gap-2 text-destructive">
            Could not be calculated
            <Button variant="outline" size="sm" className="h-6" onClick={() => calc.retry()}>
              Try again
            </Button>
          </span>
        )}
        {noFormulas && (
          <span className="flex items-center gap-2">
            {FORMULAS_UNAVAILABLE}
            <Button variant="outline" size="sm" className="h-6" onClick={() => controller.text.retry()}>
              Try again
            </Button>
          </span>
        )}
      </span>
      {summary && summary.count > 1 && (
        <span className="ml-auto flex flex-wrap gap-x-4 tabular-nums">
          <span>Sum: {number(summary.sum)}</span>
          <span>Average: {number(summary.average!)}</span>
          <span>Count: {number(summary.count)}</span>
          <span>Smallest: {number(summary.min!)}</span>
          <span>Largest: {number(summary.max!)}</span>
        </span>
      )}
    </div>
  );
}
