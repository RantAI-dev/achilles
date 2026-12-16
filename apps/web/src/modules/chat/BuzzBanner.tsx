import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Zap } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { readablePreview } from '../../lib/voiceMessage';
import type { PendingBuzz } from './mentionBuzzTypes';

export interface BuzzBannerProps {
  pending: readonly PendingBuzz[];
  nameOf: (userId: string) => string;
  onView: (messageId: string) => void;
  onAcknowledge: (messageId: string) => void | Promise<unknown>;
  acknowledgingIds?: ReadonlySet<string>;
  /** Words an attachment-only message ("Sent a file: ..."): the server's buzz preview is empty for it. */
  attachmentPreviewOf?: (messageId: string) => string | null;
}

/**
 * Room-top banner listing unacknowledged Urgent/Buzz notifications for the open conversation.
 * Below 768px it collapses into a single summary line with a count that expands on tap.
 */
export const BuzzBanner: React.FC<BuzzBannerProps> = ({
  pending,
  nameOf,
  onView,
  onAcknowledge,
  acknowledgingIds,
  attachmentPreviewOf,
}) => {
  const isMobile = useMediaQuery('(max-width: 767px)');
  const [expanded, setExpanded] = useState(false);

  if (pending.length === 0) return null;

  const countLabel =
    pending.length === 1 ? '1 urgent buzz' : `${pending.length} urgent buzzes`;

  const rows = (
    <div className="max-h-40 overflow-y-auto divide-y divide-amber-500/20">
      {pending.map((item) => {
        const senderName = nameOf(item.senderId);
        const preview = readablePreview(
          item.preview?.trim() || attachmentPreviewOf?.(item.messageId) || 'Urgent message'
        );
        const isAcking = acknowledgingIds?.has(item.messageId) ?? false;

        return (
          <div
            key={item.buzzId}
            data-testid="buzz-banner-row"
            className="flex items-center justify-between gap-3 px-3 md:px-6 py-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="h-5 w-5 rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                <Zap className="h-3 w-3" />
              </span>
              <p className="text-xs text-foreground truncate">
                <span className="font-semibold">{senderName}</span>
                <span className="text-muted-foreground"> · {preview}</span>
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onView(item.messageId)}
                className="h-7 px-2.5 text-xs text-amber-800 dark:text-amber-200 hover:bg-amber-500/15"
              >
                View
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isAcking}
                onClick={() => void onAcknowledge(item.messageId)}
                className="h-7 px-2.5 text-xs border-amber-500/35 bg-card/80 hover:bg-amber-500/15"
              >
                Got it
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );

  if (isMobile) {
    return (
      <section
        aria-label="Urgent buzzes"
        data-testid="buzz-banner"
        className="border-b border-amber-500/25 bg-amber-500/10 dark:bg-amber-500/15 shrink-0"
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left cursor-pointer"
        >
          <span className="inline-flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <Zap className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="tabular-nums">{countLabel}</span>
          </span>
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">
            <span>{expanded ? 'Hide' : 'Show'}</span>
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </span>
        </button>
        {expanded && rows}
      </section>
    );
  }

  return (
    <section
      aria-label="Urgent buzzes"
      data-testid="buzz-banner"
      className="border-b border-amber-500/25 bg-amber-500/10 dark:bg-amber-500/15 shrink-0"
    >
      {rows}
    </section>
  );
};
