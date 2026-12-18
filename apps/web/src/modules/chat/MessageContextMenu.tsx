import React, { useState } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { CheckSquare, Copy, Link2, MessageSquare, Reply } from 'lucide-react';
import { useIsPhone } from '../../lib/phone';
import { useRoomArchived } from './ArchivedRoom';
import type { ChatMessage } from './mentionBuzzTypes';
import { PhoneMessageActions } from './PhoneMessageActions';

/** What can be done to one message; a missing handler means it is not offered here. */
export interface MessageMenuActions {
  /** Quoting is offered only where the composer can send (an archived room hides it). */
  onReply?: () => void;
  /** "Reply in thread" is a main-timeline action; the thread panel passes nothing. */
  onReplyInThread?: () => void;
  onReact?: (emoji: string) => void;
  selectedEmojis?: ReadonlySet<string>;
  onTogglePin?: () => void;
  isPinned?: boolean;
  onBuzz?: () => void;
  onCreateWork?: () => void;
  onLinkExistingWork?: () => void;
  workDisabledReason?: string;
}

interface MessageContextMenuProps extends MessageMenuActions {
  message: ChatMessage;
  isSelf?: boolean;
  children: React.ReactNode;
}

const popupClass =
  'w-44 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]';
const itemClass =
  'flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium cursor-pointer outline-none data-[highlighted]:bg-accent';

/**
 * Right-click (or Shift+F10 / ContextMenu key while focus is inside) on a message opens
 * Reply, Reply in thread, and Copy text (W2-17). The trigger's `display: contents` keeps the
 * bubble layout untouched. On a phone the same message answers to touch instead.
 */
export const MessageContextMenu: React.FC<MessageContextMenuProps> = ({ isSelf = false, children, ...props }) => {
  const isPhone = useIsPhone();
  const archived = useRoomArchived();
  if (!isPhone) return <PointerMenu {...props}>{children}</PointerMenu>;
  const { message, selectedEmojis, isPinned, ...actions } = props;
  return (
    <PhoneMessageActions
      isSelf={isSelf}
      body={message.body}
      selectedEmojis={selectedEmojis}
      isPinned={isPinned}
      // An archived room refuses every write, so only Copy is left.
      {...(archived ? {} : actions)}
    >
      {children}
    </PhoneMessageActions>
  );
};

const PointerMenu: React.FC<
  Pick<
    MessageContextMenuProps,
    | 'message'
    | 'onReply'
    | 'onReplyInThread'
    | 'onCreateWork'
    | 'onLinkExistingWork'
    | 'workDisabledReason'
    | 'children'
  >
> = ({
  message,
  onReply,
  onReplyInThread,
  onCreateWork,
  onLinkExistingWork,
  workDisabledReason,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const archived = useRoomArchived();
  const showReply = Boolean(onReply) && !archived;
  const showReplyInThread = Boolean(onReplyInThread) && !archived;
  const showCopy = message.body.trim().length > 0;
  const showWork = Boolean((onCreateWork || onLinkExistingWork || workDisabledReason) && !archived);

  if (!showReply && !showReplyInThread && !showCopy && !showWork) {
    return <>{children}</>;
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(true);
  };

  return (
    <ContextMenu.Root open={open} onOpenChange={setOpen}>
      <ContextMenu.Trigger className="contents" onKeyDown={handleKeyDown}>
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner sideOffset={4} className="z-50 outline-none">
          <ContextMenu.Popup className={popupClass}>
            {showReply && (
              <ContextMenu.Item
                onClick={() => {
                  setOpen(false);
                  onReply?.();
                }}
                className={itemClass}
              >
                <Reply className="h-4 w-4" />
                <span>Reply</span>
              </ContextMenu.Item>
            )}
            {showReplyInThread && (
              <ContextMenu.Item
                onClick={() => {
                  setOpen(false);
                  onReplyInThread?.();
                }}
                className={itemClass}
              >
                <MessageSquare className="h-4 w-4" />
                <span>Reply in thread</span>
              </ContextMenu.Item>
            )}
            {showWork && (
              <>
                <ContextMenu.Item
                  disabled={!onCreateWork}
                  onClick={() => {
                    setOpen(false);
                    onCreateWork?.();
                  }}
                  className={`${itemClass} data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50`}
                >
                  <CheckSquare className="h-4 w-4" />
                  <span>Create work</span>
                </ContextMenu.Item>
                <ContextMenu.Item
                  disabled={!onLinkExistingWork}
                  onClick={() => {
                    setOpen(false);
                    onLinkExistingWork?.();
                  }}
                  className={`${itemClass} data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50`}
                >
                  <Link2 className="h-4 w-4" />
                  <span>Link existing work</span>
                </ContextMenu.Item>
                {workDisabledReason && !onCreateWork && !onLinkExistingWork && (
                  <p className="px-2.5 pb-1 text-[11px] text-muted-foreground">{workDisabledReason}</p>
                )}
              </>
            )}
            {showCopy && (
              <ContextMenu.Item
                onClick={() => {
                  setOpen(false);
                  void navigator.clipboard?.writeText(message.body).catch(() => {});
                }}
                className={itemClass}
              >
                <Copy className="h-4 w-4" />
                <span>Copy text</span>
              </ContextMenu.Item>
            )}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
};
