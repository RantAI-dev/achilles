import { useState, type FormEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { GridAxisName } from '../grid/types';
import { MAX_SIZE_PX } from '../model/limits';
import { useUnfinished } from './useUnfinished';

interface ResizeDialogProps {
  axis: GridAxisName;
  size: number;
  onClose(): void;
  onResize(size: number): void;
  /** The dialog was taken away while it was open, with a size the person had typed or null. */
  onGone(typed: string | null): void;
}

export function ResizeDialog({ axis, size, onClose, onResize, onGone }: ResizeDialogProps) {
  const [opened] = useState(() => String(Math.round(size)));
  const [value, setValue] = useState(opened);
  const finish = useUnfinished(value, (typed) => onGone(typed === opened ? null : typed));
  const close = () => {
    finish();
    onClose();
  };
  const number = Number(value);
  const valid = Number.isFinite(number) && number >= 1 && number <= MAX_SIZE_PX;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    finish();
    onResize(Math.round(number));
  };
  const label = axis === 'row' ? 'Height in pixels' : 'Width in pixels';
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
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
            <Button variant="outline" size="sm" onClick={close}>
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
