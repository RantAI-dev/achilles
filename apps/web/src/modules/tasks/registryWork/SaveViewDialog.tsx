import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { inputClass, labelClass } from './formStyles';

export interface SaveViewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (name: string) => string | null;
  initialName?: string;
}

export const SaveViewDialog: React.FC<SaveViewDialogProps> = ({ open, onOpenChange, onSave, initialName = '' }) => {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setError('');
  }, [open, initialName]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Save view"
        description="Saves the current filters, grouping, sort, layout and columns."
        initialFocus={nameInputRef}
        className="max-w-md p-0 overflow-hidden"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const problem = onSave(name);
            if (problem) {
              setError(problem);
              return;
            }
            onOpenChange(false);
          }}
          className="flex flex-col"
        >
          <div className="space-y-3 p-5">
            <label className={labelClass}>
              <span>View name</span>
              <input ref={nameInputRef} value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Q4 blocked review" className={inputClass} />
            </label>
            {error && (
              <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
