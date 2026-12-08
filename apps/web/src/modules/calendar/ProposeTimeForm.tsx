import React, { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { instantRangeOf } from './proposedTime';

interface ProposeTimeFormProps {
  /** The event's own start date and times in `timeZone`; the form starts from them. */
  startDate: string;
  startHm: string;
  endHm: string;
  timeZone: string;
  busy: boolean;
  /** The server's message for the last send, shown under the form. */
  error: string | null;
  onSubmit: (range: { startAt: string; endAt: string }) => void;
  onCancel: () => void;
}

const INPUT =
  'w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10';

/** Date, start and end for a new time. Nothing is sent when the end is not after the start. */
export const ProposeTimeForm: React.FC<ProposeTimeFormProps> = ({
  startDate,
  startHm,
  endHm,
  timeZone,
  busy,
  error,
  onSubmit,
  onCancel,
}) => {
  const [date, setDate] = useState(startDate);
  const [start, setStart] = useState(startHm);
  const [end, setEnd] = useState(endHm);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const range = instantRangeOf(date, start, end, timeZone);
    if (!range) {
      setLocalError('End must be after start');
      return;
    }
    setLocalError(null);
    onSubmit(range);
  };

  const shown = localError ?? error;

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5 rounded-lg border border-border bg-muted/35 p-3" aria-label="Propose new time">
      <div className="space-y-1">
        <label htmlFor="propose-date" className="text-xs font-medium text-foreground block">
          Date
        </label>
        <input id="propose-date" type="date" required value={date} onChange={(e) => setDate(e.target.value)} className={INPUT} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label htmlFor="propose-start" className="text-xs font-medium text-foreground block">
            Start
          </label>
          <input id="propose-start" type="time" required value={start} onChange={(e) => setStart(e.target.value)} className={INPUT} />
        </div>
        <div className="space-y-1">
          <label htmlFor="propose-end" className="text-xs font-medium text-foreground block">
            End
          </label>
          <input id="propose-end" type="time" required value={end} onChange={(e) => setEnd(e.target.value)} className={INPUT} />
        </div>
      </div>
      {shown && (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{shown}</span>
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="default" size="sm" disabled={busy}>
          {busy ? 'Sending…' : 'Send proposal'}
        </Button>
      </div>
    </form>
  );
};
