import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { CheckSquare, Copy, Link2, MessageSquareText, Pin, PinOff, Plus, Reply, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '../../lib/cn';
import { usePhoneBack } from '../../lib/usePhoneBack';
import type { MessageMenuActions } from './MessageContextMenu';
import { QUICK_REACTIONS, REACTION_SET } from './reactionSet';
import { bubbleIn, usePhoneMessageGestures } from './usePhoneMessageGestures';

const EDGE = 12;
const GAP = 10;
const ROW_H = 46;
const REACTIONS_H = 56;
const REACTIONS_W = 7 * 46 + 8;
const MENU_W = 238;
const POP =
  'absolute bg-popover text-popover-foreground shadow-(--bar-shadow) transition-[scale,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-data-[starting-style]:scale-[0.7] group-data-[starting-style]:opacity-0 group-data-[ending-style]:scale-[0.9] group-data-[ending-style]:opacity-0 motion-reduce:transition-none';

type BubbleBox = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

interface PhoneMessageActionsProps extends MessageMenuActions {
  isSelf: boolean;
  body: string;
  children: React.ReactNode;
}

/**
 * A message on a phone: hold it and it lifts off the page with reactions above and its actions
 * below; pull it right to reply. Holding is the only way to React, Pin and Buzz without a mouse.
 */
export const PhoneMessageActions: React.FC<PhoneMessageActionsProps> = ({
  isSelf, body, children, onReply, onReplyInThread, onReact, selectedEmojis, onTogglePin, isPinned = false, onBuzz,
  onCreateWork, onLinkExistingWork, workDisabledReason,
}) => {
  const [from, setFrom] = useState<BubbleBox | null>(null);
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState(false);
  const canCopy = body.trim().length > 0;

  const rows: Array<{
    label: string;
    Icon: React.ComponentType<{ className?: string }>;
    run: () => void;
    disabled?: boolean;
  }> = [];
  if (onReply) rows.push({ label: 'Reply', Icon: Reply, run: onReply });
  if (onReplyInThread) rows.push({ label: 'Reply in thread', Icon: MessageSquareText, run: onReplyInThread });
  if (onCreateWork) rows.push({ label: 'Create work', Icon: CheckSquare, run: onCreateWork });
  else if (workDisabledReason) rows.push({ label: 'Create work', Icon: CheckSquare, run: () => {}, disabled: true });
  if (onLinkExistingWork) rows.push({ label: 'Link existing work', Icon: Link2, run: onLinkExistingWork });
  else if (workDisabledReason) rows.push({ label: 'Link existing work', Icon: Link2, run: () => {}, disabled: true });
  if (canCopy) {
    rows.push({
      label: 'Copy text',
      Icon: Copy,
      run: () => void navigator.clipboard?.writeText(body).then(() => toast.success('Copied')).catch(() => {}),
    });
  }
  if (onTogglePin) rows.push({ label: isPinned ? 'Unpin message' : 'Pin message', Icon: isPinned ? PinOff : Pin, run: onTogglePin });
  if (onBuzz) rows.push({ label: 'Buzz', Icon: Zap, run: onBuzz });
  const hasActions = rows.length > 0 || Boolean(onReact);

  // One function for the life of the message: the lifted copy is rebuilt when this changes.
  const bubble = useCallback(() => (frameRef.current ? bubbleIn(frameRef.current) : null), []);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const show = (byTouch: boolean) => {
    const source = bubble();
    if (!source || !hasActions) return;
    // The press has the bubble scaled down, so its size comes from layout and only its middle from the screen.
    const rect = source.getBoundingClientRect();
    const width = Math.ceil(parseFloat(getComputedStyle(source).width) || rect.width);
    const height = source.offsetHeight || rect.height;
    setFrom({
      left: rect.left + (rect.width - width) / 2,
      top: rect.top + (rect.height - height) / 2,
      width,
      height,
    });
    setPressed(byTouch);
    setOpen(true);
  };
  const frameRef = usePhoneMessageGestures({ onHold: hasActions ? (byTouch) => show(byTouch) : undefined, onSwipeReply: onReply });

  const close = (run?: () => void) => {
    setOpen(false);
    run?.();
  };
  // Back closes the menu, not the room.
  usePhoneBack(open, () => setOpen(false));

  return (
    <>
      <div
        ref={frameRef}
        onKeyDown={(e) => {
          if (e.defaultPrevented || (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey))) return;
          e.preventDefault();
          show(false);
        }}
        className={cn(
          // Pinching stays the browser's, as in a swipe row.
          'relative flex w-full min-w-0 [touch-action:pan-y_pinch-zoom] pointer-coarse:select-none [-webkit-touch-callout:none]',
          isSelf ? 'justify-end' : 'justify-start',
          open && '[&_[data-testid=message-bubble]]:opacity-0'
        )}
      >
        <span
          data-reply-hint
          aria-hidden="true"
          className="absolute left-0 top-1/2 -mt-[17px] grid h-[34px] w-[34px] scale-50 place-items-center rounded-full bg-muted text-foreground opacity-0 transition-colors duration-150 data-ready:bg-primary data-ready:text-primary-foreground"
        >
          <Reply className="h-[18px] w-[18px]" />
        </span>
        {children}
        {/* Holding has no equivalent for a screen reader, so the same menu has a button there. */}
        {hasActions && (
          <button
            ref={actionsButton}
            type="button"
            onClick={() => show(false)}
            className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:right-1 focus-visible:top-1 focus-visible:z-10 focus-visible:rounded-full focus-visible:bg-popover focus-visible:px-2.5 focus-visible:py-1 focus-visible:text-xs focus-visible:shadow-(--bar-shadow)"
          >
            Message actions
          </button>
        )}
      </div>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-background/60 backdrop-blur-md transition-opacity duration-200 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
          <Dialog.Popup
            aria-label="Message actions"
            // Opened by a finger, focus would only draw a ring; a keyboard needs it inside.
            initialFocus={!pressed}
            // Back to the message's own button, so the next Tab continues from there.
            finalFocus={() => (pressed ? false : actionsButton.current)}
            className="group fixed inset-0 z-50 select-none outline-none transition-opacity duration-200 [-webkit-touch-callout:none]"
          >
            {from && (
              <Lifted from={from} pressed={pressed} source={bubble} isSelf={isSelf} menuHeight={rows.length * ROW_H + 12 + (workDisabledReason ? 32 : 0)} onDismiss={() => close()}
                reactions={onReact && ((emoji) => close(() => onReact(emoji)))} selectedEmojis={selectedEmojis}
              >
                {rows.map(({ label, Icon, run, disabled }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={disabled}
                    title={disabled ? workDisabledReason : undefined}
                    onClick={() => close(run)}
                    className="flex w-full cursor-pointer items-center gap-3 rounded-[14px] px-3 text-left text-base outline-none active:bg-accent focus-visible:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ height: ROW_H }}
                  >
                    <Icon className="h-5 w-5 text-muted-foreground" />
                    {label}
                  </button>
                ))}
                {workDisabledReason && (
                  <p className="px-3 pb-1 text-xs text-muted-foreground">{workDisabledReason}</p>
                )}
              </Lifted>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
};

interface LiftedProps {
  from: BubbleBox;
  /** The finger that opened this is still down. */
  pressed: boolean;
  source: () => HTMLElement | null;
  isSelf: boolean;
  menuHeight: number;
  reactions?: (emoji: string) => void;
  selectedEmojis?: ReadonlySet<string>;
  onDismiss: () => void;
  children: React.ReactNode;
}

/** The copy of the bubble and what opens around it, kept inside the screen whatever the bubble's height. */
const Lifted: React.FC<LiftedProps> = ({ from, pressed, source, isSelf, menuHeight, reactions, selectedEmojis, onDismiss, children }) => {
  const copyRef = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  // Lifting the finger that opened this is a click on whatever opened under it.
  const ready = useRef(!pressed);
  useEffect(() => {
    const arm = () => setTimeout(() => { ready.current = true; }, 60);
    const late = setTimeout(() => { ready.current = true; }, 900);
    window.addEventListener('pointerup', arm, { once: true });
    window.addEventListener('pointercancel', arm, { once: true });
    return () => {
      clearTimeout(late);
      window.removeEventListener('pointerup', arm);
      window.removeEventListener('pointercancel', arm);
    };
  }, []);

  const screen = window.innerHeight;
  const above = reactions ? REACTIONS_H + GAP : 0;
  const topEdge = EDGE + 44;
  // Never shorter than a line: on a very short screen the whole view scrolls instead.
  const height = Math.max(Math.min(from.height, ROW_H), Math.min(from.height, screen - topEdge - above - GAP - menuHeight - EDGE * 2));
  const top = Math.max(topEdge + above, Math.min(from.top, screen - EDGE * 2 - menuHeight - GAP - height));
  // Both line up with the bubble's own edge, as far as the screen's width lets them.
  const side = (width: number) =>
    isSelf ? { right: EDGE } : { left: Math.max(EDGE, Math.min(from.left, window.innerWidth - EDGE - width)) };
  const origin = isSelf ? 'right' : 'left';

  useLayoutEffect(() => {
    const host = copyRef.current;
    const bubble = source();
    if (!host || !bubble) return;
    const copy = bubble.cloneNode(true) as HTMLElement;
    copy.removeAttribute('data-testid');
    copy.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
    Object.assign(copy.style, { maxWidth: 'none', width: '100%', opacity: '1', scale: '', translate: '', transition: 'none', animation: 'none' });
    host.replaceChildren(copy);
    if (typeof host.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    host.animate([{ transform: `translateY(${from.top - top}px) scale(0.97)` }, { transform: 'none' }], {
      duration: 300,
      easing: 'cubic-bezier(0.2, 0.9, 0.25, 1.04)',
    });
  }, [source, from, top]);

  const emojis = all ? REACTION_SET : QUICK_REACTIONS;
  return (
    <div
      className="absolute inset-0 overflow-y-auto overscroll-contain"
      onClickCapture={(e) => {
        if (!ready.current) e.stopPropagation();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div
        ref={copyRef}
        aria-hidden="true"
        inert
        className={cn('absolute overflow-hidden rounded-2xl transition-opacity duration-150 group-data-[ending-style]:opacity-0', all && 'opacity-0')}
        style={{ left: from.left, width: from.width, top, height }}
      />
      {reactions && (
        <div
          role="group"
          aria-label="Reactions"
          className={cn(POP, 'grid grid-cols-7 p-1', all ? 'max-h-[288px] overflow-y-auto overscroll-contain rounded-[24px]' : 'rounded-[28px]')}
          style={{ ...side(REACTIONS_W), transformOrigin: `${origin} bottom`, ...(all ? { top: topEdge } : { top: top - above }) }}
        >
          {emojis.map((emoji) => {
            const on = selectedEmojis?.has(emoji) ?? false;
            return (
              <button
                key={emoji}
                type="button"
                aria-label={emoji}
                aria-pressed={on}
                onClick={() => reactions(emoji)}
                className={cn(
                  'grid h-12 w-[46px] cursor-pointer place-items-center rounded-full text-[26px] leading-none outline-none transition-transform duration-150 active:scale-125 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
                  on && 'bg-bubble-own'
                )}
              >
                {emoji}
              </button>
            );
          })}
          {!all && (
            <button
              type="button"
              aria-label="More reactions"
              onClick={() => setAll(true)}
              className="grid h-12 w-[46px] cursor-pointer place-items-center rounded-full text-muted-foreground outline-none active:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plus className="h-[22px] w-[22px]" />
            </button>
          )}
        </div>
      )}
      {!all && menuHeight > 12 && (
        <div className={cn(POP, 'rounded-[20px] p-1.5')} style={{ ...side(MENU_W), width: MENU_W, top: top + height + GAP, transformOrigin: `${origin} top` }}>
          {children}
        </div>
      )}
    </div>
  );
};
