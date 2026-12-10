import React from 'react';
import { ArrowUpRight, MailOpen } from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../../components/ui/dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';
import type { InboxItem } from './useHomeInbox';
import { toneClass, toneForSeed } from '../../lib/calendarTone';

interface Props {
  item: InboxItem | null;
  onClose: () => void;
}

/**
 * A quick read of one Inbox item without leaving Home: the sender, the mail or message, and a way
 * on to the full app. Opening it marks the item read; mail can be marked unread again from here.
 */
export const HomeInboxPeek: React.FC<Props> = ({ item, onClose }) => (
  <Dialog open={item !== null} onOpenChange={(open) => !open && onClose()}>
    {item && (
      <DialogContent showCloseButton={false} className="max-w-xl" alignTop>
        <div className="flex items-start gap-3 px-5 pb-3 pt-4">
          {item.user ? (
            <UserAvatar user={item.user} size="sm" className="[&>div]:h-9 [&>div]:w-9 [&>div]:text-xs" />
          ) : (
            <span
              className={`grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[color-mix(in_oklab,var(--ce-bar)_30%,var(--card))] text-xs font-semibold text-[var(--ce-text)] ${toneClass(toneForSeed(item.sender))}`}
            >
              {item.initials}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-foreground">{item.sender}</div>
            <div className="truncate text-[12.5px] text-fg-3">
              {item.where} · {item.when}
            </div>
          </div>
          <DialogClose className="-mr-2 -mt-1" />
        </div>

        <div className="px-5 pb-5">
          {item.subject ? (
            <DialogTitle className="mb-2 text-[17px] leading-snug">{item.subject}</DialogTitle>
          ) : (
            <DialogTitle className="sr-only">Message from {item.sender}</DialogTitle>
          )}
          <div className="scroll-fade-y max-h-[50vh] overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-fg-2">
            {item.body}
          </div>
        </div>

        <div className="flex items-center gap-2 border-t border-border px-5 py-3">
          {item.app === 'Mail' && (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2.5"
              onClick={() => {
                item.setRead(false);
                onClose();
              }}
            >
              <MailOpen className="h-3.5 w-3.5" />
              Mark as unread
            </Button>
          )}
          <div className="flex-1" />
          <Button
            size="sm"
            onClick={() => {
              onClose();
              item.open();
            }}
          >
            Open in {item.app}
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </DialogContent>
    )}
  </Dialog>
);
