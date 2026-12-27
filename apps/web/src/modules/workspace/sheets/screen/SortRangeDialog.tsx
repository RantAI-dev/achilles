/** "Sort range": whether the first row is a header, and by which columns in which direction. */
import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { Select } from '../../../../components/ui/select';
import { cellName, columnName } from '../grid/columnName';
import type { Area } from '../grid/types';
import type { Controller } from './controller';
import { rangeArea, sortDialogs, type SortRange } from './sortDialogState';
import { sortRows } from './sorting';
import { useForSheet } from './useForSheet';

/** A column by its id, so that it stays the same one when others insert beside it. */
interface Key {
  col: string;
  descending: boolean;
}

const DIRECTIONS = [
  { value: 'az', label: 'A to Z' },
  { value: 'za', label: 'Z to A' },
];

export function SortRangeDialog({ controller }: { controller: Controller }) {
  const [range, setRange] = useForSheet<SortRange>(controller);
  useLayoutEffect(() => {
    sortDialogs.set(controller, setRange);
    return () => void sortDialogs.delete(controller);
  });
  const area = range && rangeArea(controller.view(), range);
  const close = () => {
    setRange(null);
    controller.after.focusGrid = true;
    controller.emit();
  };
  // Every row or column of the range was deleted by another.
  useLayoutEffect(() => {
    if (range && !area) close();
  });
  if (!area) return null;
  return <Choices controller={controller} area={area} onClose={close} />;
}

function Choices({ controller, area, onClose }: { controller: Controller; area: Area; onClose(): void }) {
  const view = controller.view();
  const cols = Array.from({ length: area.right - area.left + 1 }, (_, i) => area.left + i);
  const ids = cols.map((col) => view.colAt(col)!);
  const [header, setHeader] = useState(false);
  const [chosen, setKeys] = useState<Key[]>(() => [{ col: ids[0], descending: false }]);
  const held = chosen.filter(({ col }) => ids.includes(col));
  const keys = held.length > 0 ? held : [{ col: ids[0], descending: false }];
  const form = useRef<HTMLFormElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const headerBox = useId();
  const source = controller.workbook!.source(view.id);
  const options = cols.map((col, i) => ({
    value: ids[i],
    label: (header && source.cell(area.top, col)?.text) || `Column ${columnName(col)}`,
  }));
  const unused = ids.find((id) => !keys.some((key) => key.col === id));
  const change = (at: number, key: Partial<Key>) => setKeys(keys.map((old, i) => (i === at ? { ...old, ...key } : old)));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onClose();
    const rows = header ? { ...area, top: area.top + 1 } : area;
    sortRows(
      controller,
      rows,
      keys.map(({ col, descending }) => ({ col: view.colOf(col)!, descending })),
    );
  };

  const description = `${cellName({ row: area.top, col: area.left })}:${cellName({ row: area.bottom, col: area.right })}`;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* The screen gives the focus to the grid; the menu entry that opened this is gone. */}
      <DialogContent
        title="Sort range"
        description={description}
        finalFocus={false}
        initialFocus={() => form.current?.querySelector<HTMLElement>('[role="checkbox"]') ?? true}
        className="max-w-sm"
      >
        <form ref={form} onSubmit={submit} className="flex flex-col gap-3 px-5 py-3">
          {/* The label stands beside the box: around it, one press of Space can count twice. */}
          <div className="flex items-center gap-2 text-sm">
            <Checkbox id={headerBox} checked={header} onCheckedChange={setHeader} />
            <label htmlFor={headerBox}>Data has header row</label>
          </div>
          {keys.map((key, i) => (
            <div key={key.col} className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-xs text-muted-foreground">{i === 0 ? 'Sort by' : 'Then by'}</span>
              <Select
                size="sm"
                className="min-w-0 flex-1"
                aria-label={`Sort column ${i + 1}`}
                value={key.col}
                onValueChange={(col) => change(i, { col })}
                options={options.filter(({ value }) => value === key.col || !keys.some((other) => other.col === value))}
              />
              <Select
                size="sm"
                className="w-24 shrink-0"
                aria-label={`Order of column ${i + 1}`}
                value={key.descending ? 'za' : 'az'}
                onValueChange={(value) => change(i, { descending: value === 'za' })}
                options={DIRECTIONS}
              />
              {keys.length > 1 && (
                <Button
                  variant="ghost"
                  size="iconSm"
                  aria-label={`Remove sort column ${i + 1}`}
                  onClick={() => {
                    // Its button goes with the row.
                    add.current?.focus();
                    setKeys(keys.filter((_, at) => at !== i));
                  }}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
          <Button
            ref={add}
            variant="outline"
            size="sm"
            className="self-start aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            // Not `disabled`: it keeps the focus when the last column is added, and takes it when one is removed.
            aria-disabled={unused === undefined}
            onClick={() => unused !== undefined && setKeys([...keys, { col: unused, descending: false }])}
          >
            Add another sort column
          </Button>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm">
              Sort
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
