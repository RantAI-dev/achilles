/** A field for a format code of one's own. */
import { useState, type FormEvent } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { MAX_NUM_FMT_LEN } from '../../model/limits';
import { FIELD } from './ColorPicker';

interface CustomFormatDialogProps {
  current: string;
  onClose(): void;
  onCloseComplete(open: boolean): void;
  onApply(code: string): void;
}

function CodeForm({ current, onClose, onApply }: Pick<CustomFormatDialogProps, 'current' | 'onClose' | 'onApply'>) {
  const [code, setCode] = useState(current);
  const [refused, setRefused] = useState(false);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const length = [...code].length;
    if (length > 0 && length <= MAX_NUM_FMT_LEN) onApply(code);
    else setRefused(true);
  };
  return (
    <form onSubmit={apply} noValidate className="flex flex-col gap-3 px-5 py-3">
      <label className="flex flex-col gap-1 text-sm">
        Format code
        <input
          autoFocus
          aria-invalid={refused}
          spellCheck={false}
          autoComplete="off"
          className={`${FIELD} font-mono`}
          value={code}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setCode(event.target.value);
            setRefused(false);
          }}
        />
      </label>
      {refused && (
        <p role="alert" className="text-xs text-destructive">
          Type a format code of 1 to {MAX_NUM_FMT_LEN} characters
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm">
          Apply
        </Button>
      </div>
    </form>
  );
}

export function CustomFormatDialog({ open, onClose, onCloseComplete, ...form }: CustomFormatDialogProps & { open: boolean }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()} onOpenChangeComplete={onCloseComplete}>
      {/* The toolbar gives the focus to the grid; the menu entry that opened this is gone. */}
      <DialogContent title="Custom number format" finalFocus={false} className="max-w-xs">
        <CodeForm onClose={onClose} {...form} />
      </DialogContent>
    </Dialog>
  );
}
