import { useEffect, useRef } from 'react';

const HOLD_MS = 380;
const SLOP_PX = 8;
/** How far a message is pulled before letting go replies to it. */
const REPLY_PX = 52;
/** Safari's own back swipe starts at the edge; a message there leaves it alone. */
const EDGE_PX = 24;

interface GestureOptions {
  enabled: boolean;
  /** `pressed` while a finger is still down on the message, so false for a mouse's right click. */
  onHold: (pressed: boolean) => void;
  /** Absent where replying is not offered, and the message then does not move. */
  onSwipeReply?: () => void;
}

const bubbleIn = (frame: HTMLElement) => frame.querySelector<HTMLElement>('[data-testid="message-bubble"]');
const isControl = (target: EventTarget | null) =>
  target instanceof Element && target.closest('input, textarea, select, audio, video, [role="slider"]') !== null;

/**
 * Touch on one message: hold it for its actions, pull it right to reply, as in WhatsApp. The bubble
 * follows the finger by direct style writes, with no render per move. `frame` holds the bubble and a
 * `[data-reply-hint]` icon.
 */
export function usePhoneMessageGestures({ enabled, onHold, onSwipeReply }: GestureOptions) {
  const frameRef = useRef<HTMLDivElement>(null);
  const options = useRef({ onHold, onSwipeReply });
  useEffect(() => {
    options.current = { onHold, onSwipeReply };
  });

  useEffect(() => {
    const frame = frameRef.current;
    if (!enabled || !frame) return;
    let pointer: number | null = null;
    let startX = 0;
    let startY = 0;
    let pull = 0;
    let axis: 'x' | 'y' | null = null;
    let held = false;
    let mouse = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const hint = () => frame.querySelector<HTMLElement>('[data-reply-hint]');
    const press = (on: boolean) => {
      const bubble = bubbleIn(frame);
      if (bubble) bubble.style.scale = on ? '0.97' : '';
    };
    const settle = () => {
      clearTimeout(timer);
      press(false);
      pointer = null;
      if (axis !== 'x') return;
      const bubble = bubbleIn(frame);
      if (bubble) {
        bubble.style.transition = 'translate 280ms cubic-bezier(0.23, 1, 0.32, 1)';
        bubble.style.translate = '';
      }
      const icon = hint();
      if (icon) {
        icon.style.opacity = '';
        icon.style.scale = '';
        delete icon.dataset.ready;
      }
    };

    const onDown = (e: PointerEvent) => {
      mouse = e.pointerType === 'mouse';
      // The page behind an open menu can miss the lift, so a held press never blocks the next one.
      if (mouse || (pointer !== null && !held) || isControl(e.target)) return;
      pointer = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      pull = 0;
      axis = null;
      held = false;
      const bubble = bubbleIn(frame);
      if (!bubble || !(e.target instanceof Node) || !bubble.contains(e.target)) return;
      bubble.style.transition = 'scale 160ms cubic-bezier(0.23, 1, 0.32, 1)';
      press(true);
      timer = setTimeout(() => {
        held = true;
        press(false);
        navigator.vibrate?.(8);
        options.current.onHold(true);
      }, HOLD_MS);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== pointer || held) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (axis === null) {
        if (Math.hypot(dx, dy) < SLOP_PX) return;
        clearTimeout(timer);
        press(false);
        const sideways = dx > 0 && dx > Math.abs(dy) * 1.4 && startX > EDGE_PX;
        axis = sideways && options.current.onSwipeReply ? 'x' : 'y';
        if (axis === 'x') frame.setPointerCapture?.(e.pointerId);
      }
      if (axis !== 'x') return;
      const raw = Math.max(0, dx - SLOP_PX);
      pull = raw < 64 ? raw : 64 + (raw - 64) * 0.2;
      const bubble = bubbleIn(frame);
      if (bubble) {
        bubble.style.transition = 'none';
        bubble.style.translate = `${pull}px 0`;
      }
      const icon = hint();
      if (!icon) return;
      icon.style.opacity = String(Math.min(1, pull / 44));
      icon.style.scale = String(Math.min(1, 0.5 + pull / 90));
      const ready = pull >= REPLY_PX;
      if (ready !== (icon.dataset.ready !== undefined)) {
        if (ready) {
          icon.dataset.ready = '';
          navigator.vibrate?.(8);
        } else delete icon.dataset.ready;
      }
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      const replies = axis === 'x' && pull >= REPLY_PX;
      settle();
      if (replies) options.current.onSwipeReply?.();
    };
    const onCancel = (e: PointerEvent) => {
      if (e.pointerId === pointer) settle();
    };
    // The lift after a hold or a pull is not a tap on the link or file under the finger.
    const onClick = (e: MouseEvent) => {
      const lift = held || axis === 'x';
      held = false;
      axis = null;
      // A key press on a link has no click count, and no finger to lift.
      if (!lift || e.detail === 0) return;
      e.preventDefault();
      e.stopPropagation();
    };
    // Android opens its own menu on a long press; a mouse in a narrow window gets the actions instead.
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (mouse) options.current.onHold(false);
    };

    frame.addEventListener('pointerdown', onDown);
    frame.addEventListener('pointermove', onMove);
    frame.addEventListener('pointerup', onUp);
    frame.addEventListener('pointercancel', onCancel);
    frame.addEventListener('click', onClick, true);
    frame.addEventListener('contextmenu', onContextMenu);
    return () => {
      settle();
      frame.removeEventListener('pointerdown', onDown);
      frame.removeEventListener('pointermove', onMove);
      frame.removeEventListener('pointerup', onUp);
      frame.removeEventListener('pointercancel', onCancel);
      frame.removeEventListener('click', onClick, true);
      frame.removeEventListener('contextmenu', onContextMenu);
    };
  }, [enabled]);

  return frameRef;
}
