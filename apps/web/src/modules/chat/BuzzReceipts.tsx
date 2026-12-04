import React, { useMemo } from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Popover } from '@base-ui/react/popover';
import { Check, CheckCircle2, Clock, Loader2, X, Zap } from 'lucide-react';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { syntheticUserProfile } from './chatHelpers';
import type { Buzz, BuzzRecipient } from './mentionBuzzTypes';

export interface BuzzReceiptsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  buzzes: readonly Buzz[];
  loading: boolean;
  nameOf?: (userId: string) => string;
  trigger: React.ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
}

function mergeBuzzRecipients(buzzes: readonly Buzz[]): BuzzRecipient[] {
  const byUser = new Map<string, BuzzRecipient>();
  for (const buzz of buzzes) {
    for (const r of buzz.recipients) {
      byUser.set(r.userId, r);
    }
  }
  return Array.from(byUser.values());
}

function receiptStatus(r: BuzzRecipient): {
  label: 'Acknowledged' | 'Read' | 'Not read';
  toneClass: string;
  icon: React.ReactNode;
} {
  if (r.acknowledgedAt !== null) {
    return {
      label: 'Acknowledged',
      toneClass: 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/12 border-emerald-500/25',
      icon: <CheckCircle2 className="h-3 w-3 shrink-0" />,
    };
  }
  if (r.isRead) {
    return {
      label: 'Read',
      toneClass: 'text-primary bg-primary/10 border-primary/25',
      icon: <Check className="h-3 w-3 shrink-0" />,
    };
  }
  return {
    label: 'Not read',
    toneClass: 'text-amber-700 dark:text-amber-300 bg-amber-500/10 border-amber-500/25',
    icon: <Clock className="h-3 w-3 shrink-0" />,
  };
}

interface ReceiptsBodyProps {
  recipients: readonly BuzzRecipient[];
  loading: boolean;
  nameOf?: (userId: string) => string;
  onClose?: () => void;
  showMobileHandle?: boolean;
}

const ReceiptsBody: React.FC<ReceiptsBodyProps> = ({
  recipients,
  loading,
  nameOf,
  onClose,
  showMobileHandle = false,
}) => {
  const ackedCount = recipients.filter((r) => r.acknowledgedAt !== null).length;

  return (
    <div className="flex flex-col min-h-0">
      {showMobileHandle && (
        <div className="pt-2 pb-1 flex justify-center shrink-0">
          <div className="h-1 w-9 rounded-full bg-border" />
        </div>
      )}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-border shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <Zap className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          <span className="text-xs font-semibold text-foreground truncate">Urgent receipts</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {!loading && recipients.length > 0 && (
            <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
              {ackedCount}/{recipients.length} acknowledged
            </span>
          )}
          {onClose && (
            <button
              type="button"
              aria-label="Close receipts"
              onClick={onClose}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="max-h-64 overflow-y-auto p-2 space-y-1">
        {loading ? (
          <div role="status" className="py-6 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading receipts…</span>
          </div>
        ) : recipients.length === 0 ? (
          <p className="py-5 text-center text-xs text-muted-foreground">No receipts yet.</p>
        ) : (
          recipients.map((r) => {
            const name = nameOf?.(r.userId)?.trim() || 'Former member';
            const status = receiptStatus(r);
            return (
              <div
                key={r.userId}
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <UserAvatar user={syntheticUserProfile(r.userId, name)} size="xs" />
                  <span className="text-xs font-medium text-foreground truncate">{name}</span>
                </div>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium shrink-0 ${status.toneClass}`}
                >
                  {status.icon}
                  <span>{status.label}</span>
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

/**
 * Displays Urgent/Buzz delivery & acknowledgement receipts for the message sender.
 * Renders as an origin-aware popover on desktop and a bottom sheet below 768px.
 */
export const BuzzReceipts: React.FC<BuzzReceiptsProps> = ({
  open,
  onOpenChange,
  buzzes,
  loading,
  nameOf,
  trigger,
  side = 'top',
  align = 'end',
}) => {
  const isMobile = useMediaQuery('(max-width: 767px)');
  const recipients = useMemo(() => mergeBuzzRecipients(buzzes), [buzzes]);

  if (isMobile) {
    return (
      <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
        <BaseDialog.Trigger render={trigger} />
        <BaseDialog.Portal>
          <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px] transition-opacity duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 motion-reduce:transition-none" />
          <BaseDialog.Popup
            data-chat-popover="buzz-receipts"
            data-testid="buzz-receipts-sheet"
            aria-label="Urgent receipts"
            className="fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border-t border-border bg-popover pb-4 text-popover-foreground shadow-xl outline-none transition-transform duration-250 ease-[cubic-bezier(0.32,0.72,0,1)] data-[starting-style]:translate-y-full data-[ending-style]:translate-y-full motion-reduce:transition-none"
          >
            <ReceiptsBody
              recipients={recipients}
              loading={loading}
              nameOf={nameOf}
              onClose={() => onOpenChange(false)}
              showMobileHandle
            />
          </BaseDialog.Popup>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger render={trigger} />
      <Popover.Portal>
        <Popover.Positioner side={side} align={align} sideOffset={6} className="z-50">
          <Popover.Popup
            data-chat-popover="buzz-receipts"
            data-testid="buzz-receipts-popover"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                onOpenChange(false);
              }
            }}
            className="w-80 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.95] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.95] motion-reduce:transition-none"
          >
            <ReceiptsBody recipients={recipients} loading={loading} nameOf={nameOf} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
