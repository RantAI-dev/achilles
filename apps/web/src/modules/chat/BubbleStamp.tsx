import React from 'react';
import { Check, CheckCheck } from 'lucide-react';
import { formatFullDateTime, formatMessageTime } from './chatHelpers';

interface BubbleStampProps {
  createdAt: string;
  timeZone: string;
  /** Who read an own message; ticks show only when this is given. */
  receipt?: { readers: number; total: number } | null;
}

/** Room the last line keeps so the stamp, which sits over the bubble's corner, never covers a word. */
export const BubbleStampRoom: React.FC<{ withTicks: boolean }> = ({ withTicks }) => (
  <span aria-hidden className={`inline-block h-3 ${withTicks ? 'w-[66px]' : 'w-[42px]'}`} />
);

/** The time in a bubble's bottom-right corner, with read ticks on an own message, as in WhatsApp and Telegram. */
export const BubbleStamp: React.FC<BubbleStampProps & { floating: boolean }> = ({ createdAt, timeZone, receipt, floating }) => {
  const read = receipt ? Math.max(0, Math.min(receipt.readers, receipt.total)) : 0;
  const label = receipt && receipt.total > 0 ? `Read by ${read} of ${receipt.total}` : null;
  return (
    <span
      data-testid="bubble-stamp"
      className={`${floating ? 'absolute right-3 bottom-[7px]' : 'mt-1 flex justify-end'} inline-flex items-center gap-1 text-[11px] leading-none text-muted-foreground tabular-nums select-none`}
    >
      <time dateTime={createdAt} title={formatFullDateTime(createdAt, timeZone)}>
        {formatMessageTime(createdAt, timeZone)}
      </time>
      {label && (
        <span role="img" aria-label={label} title={label} className={read > 0 ? 'text-link' : undefined}>
          {read > 0 ? <CheckCheck className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
        </span>
      )}
    </span>
  );
};
