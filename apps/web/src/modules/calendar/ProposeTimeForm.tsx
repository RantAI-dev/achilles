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
  'h-8 rounded-md border border-border bg-background px-2 text-[13px] tabular-nums text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10';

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
    <form
      onSubmit={handleSubmit}
      className="space-y-3 border-t border-border bg-muted/40 px-4 pb-3.5 pt-3"
      aria-label="Propose new time"
    >
      <p className="text-xs text-muted-foreground">Propose a new time</p>
      <label htmlFor="propose-date" className="sr-only">
        Date
      </label>
      <input id="propose-date" type="date" required value={date} onChange={(e) => setDate(e.target.value)} className={`${INPUT} w-full`} />
      <div className="flex items-center gap-1.5">
        <label htmlFor="propose-start" className="sr-only">
          Start
        </label>
        <input id="propose-start" type="time" required value={start} onChange={(e) => setStart(e.target.value)} className={`${INPUT} min-w-0 flex-1`} />
        <span aria-hidden className="text-muted-foreground">
          –
        </span>
        <label htmlFor="propose-end" className="sr-only">
          End
        </label>
        <input id="propose-end" type="time" required value={end} onChange={(e) => setEnd(e.target.value)} className={`${INPUT} min-w-0 flex-1`} />
      </div>
      {shown && (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{shown}</span>
        </p>
      )}
      <div className="flex items-center justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" className="rounded-full" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="default" size="sm" className="rounded-full px-3.5" disabled={busy}>
          {busy ? 'Sending…' : 'Send proposal'}
        </Button>
      </div>
    </form>
  );
};
