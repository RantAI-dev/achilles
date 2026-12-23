import { useState, type FormEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { GridAxisName } from '../grid/types';
import { MAX_SIZE_PX } from '../model/limits';

interface ResizeDialogProps {
  axis: GridAxisName;
  size: number;
  onClose(): void;
  onResize(size: number): void;
}

export function ResizeDialog({ axis, size, onClose, onResize }: ResizeDialogProps) {
  const [value, setValue] = useState(String(Math.round(size)));
  const number = Number(value);
  const valid = Number.isFinite(number) && number >= 1 && number <= MAX_SIZE_PX;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) onResize(Math.round(number));
  };
  const label = axis === 'row' ? 'Height in pixels' : 'Width in pixels';
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* The screen gives the focus to the grid; the menu entry that opened this is gone. */}
      <DialogContent title={axis === 'row' ? 'Row height' : 'Column width'} finalFocus={false} className="max-w-xs">
        <form onSubmit={submit} className="flex flex-col gap-3 px-5 py-3">
          <label className="flex flex-col gap-1 text-sm">
            {label}
            <input
              type="number"
              min={1}
              max={MAX_SIZE_PX}
              autoFocus
              aria-invalid={!valid}
              className="rounded-md border border-border bg-card px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              value={value}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setValue(event.currentTarget.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!valid}>
              Resize
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
