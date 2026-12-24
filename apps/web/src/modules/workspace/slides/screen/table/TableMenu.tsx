/* The grid in the toolbar that a table of some rows and columns is chosen from. */
import { useState, type KeyboardEvent } from 'react';
import { ChevronDown, Table } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../../components/ui/popover';
import { cn } from '../../../../../lib/cn';
import { TOOLBAR_BUTTON, ToolbarTip } from '../../../docs/ToolbarButton';

const COLS = 10;
const ROWS = 8;
const count = (length: number) => Array.from({ length }, (_, at) => at + 1);
const within = (value: number, most: number) => Math.min(Math.max(value, 1), most);
/** Where each key goes from a size, columns first. */
const KEYS: Record<string, (cols: number, rows: number) => [number, number]> = {
  ArrowLeft: (cols, rows) => [cols - 1, rows],
  ArrowRight: (cols, rows) => [cols + 1, rows],
  ArrowUp: (cols, rows) => [cols, rows - 1],
  ArrowDown: (cols, rows) => [cols, rows + 1],
  Home: (_, rows) => [1, rows],
  End: (_, rows) => [COLS, rows],
};

export function TableMenu({ onPick }: { onPick: (rows: number, cols: number) => void }) {
  const [open, setOpen] = useState(false);
  const [[cols, rows], setSize] = useState<[number, number]>([1, 1]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const to = KEYS[event.key];
    if (!to) return;
    // Or the toolbar, which the popup belongs to for React, walks its buttons too.
    event.preventDefault();
    event.stopPropagation();
    const [across, down] = to(cols, rows);
    event.currentTarget.querySelector<HTMLElement>(`[aria-label="${within(across, COLS)} by ${within(down, ROWS)}"]`)?.focus();
  };

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSize([1, 1]);
      }}
    >
      <ToolbarTip label="Insert table">
        <PopoverTrigger render={<Button variant="ghost" size="sm" aria-label="Insert table" className={cn(TOOLBAR_BUTTON, 'gap-0.5 px-1.5')} />}>
          <Table aria-hidden="true" className="size-4" />
          <ChevronDown aria-hidden="true" className="size-3 opacity-60" />
        </PopoverTrigger>
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label="Table size">
        <div role="grid" aria-label="Columns by rows" onKeyDown={onKeyDown} className="flex flex-col gap-0.5">
          {count(ROWS).map((row) => (
            <div key={row} role="row" className="flex gap-0.5">
              {count(COLS).map((col) => (
                <button
                  key={col}
                  type="button"
                  role="gridcell"
                  aria-label={`${col} by ${row}`}
                  aria-selected={col <= cols && row <= rows}
                  tabIndex={col === cols && row === rows ? 0 : -1}
                  onPointerEnter={() => setSize([col, row])}
                  onFocus={() => setSize([col, row])}
                  onClick={() => {
                    setOpen(false);
                    onPick(row, col);
                  }}
                  className="size-4 rounded-sm border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring aria-selected:border-primary aria-selected:bg-primary/20"
                />
              ))}
            </div>
          ))}
        </div>
        <p data-table-size="" aria-live="polite" className="pt-1 text-center text-xs text-muted-foreground">
          {cols} by {rows}
        </p>
      </PopoverContent>
    </PopoverRoot>
  );
}
