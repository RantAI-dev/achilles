import React, { useEffect, useRef } from 'react';
import { ArrowUp, Mic } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import { microphoneInUse, useRecorder, type VoicePhase, type VoiceRecorder } from './state/voiceRecorder';

/** Shorter presses are taps: the recording goes on hands free. */
const TAP_MS = 450;
const SHORTEST_SECONDS = 0.8;
const CANCEL_PX = 105;
const LOCK_PX = 70;

const ICON = 'col-start-1 row-start-1 transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none';

interface ComposerSendButtonProps {
  /** The field is empty and this browser can record, so the button is the microphone. */
  mic: boolean;
  canSend: boolean;
  recorder: VoiceRecorder;
  phase: VoicePhase;
  onSendVoice: () => void;
}

export function deleteRecording(recorder: VoiceRecorder): void {
  recorder.cancel();
  toast('Recording deleted', { duration: 1800 });
}

/**
 * The one round button of the composer: the microphone while the field is empty, Send once there is
 * something to send. Hold to talk and let go to send, slide left to cancel or up to go on hands
 * free; one tap starts hands free, as in WhatsApp.
 */
export const ComposerSendButton: React.FC<ComposerSendButtonProps> = ({ mic, canSend, recorder, phase, onSendVoice }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const press = useRef<{ x: number; y: number; at: number } | null>(null);
  /** The click that ends the press that started the recording is not a press on Send. */
  const startedByPress = useRef(false);
  const level = useRecorder(recorder, (r) => (r.phase === 'hold' ? (r.levels.at(-1) ?? 0) : 0));
  const holding = phase === 'hold';
  const recording = phase !== 'idle';
  const showMic = mic && (!recording || holding);

  // The button follows the finger by direct writes; back in place once it is not held.
  const follow = (dx: number, dy: number) => {
    const root = ref.current?.closest('form');
    if (ref.current) ref.current.style.translate = `${dx}px ${dy}px`;
    const slide = root?.querySelector<HTMLElement>('[data-voice-slide]');
    if (slide) {
      slide.style.translate = `${dx / 2}px 0`;
      slide.style.opacity = String(Math.max(0, 1 + dx / 110));
    }
    const lock = root?.querySelector<HTMLElement>('[data-voice-lock]');
    if (lock) lock.style.translate = `0 ${dy * 0.4}px`;
  };
  useEffect(() => {
    if (!holding && ref.current) ref.current.style.translate = '';
  }, [holding]);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // An open dialog keeps its Esc, and a recording waiting here yields to one running elsewhere.
      if (e.target instanceof Element && e.target.closest('[role="dialog"], [role="menu"]')) return;
      if (recorder.phase === 'review' && microphoneInUse()) return;
      // Otherwise it belongs to the recording, not to the thread panel or the room.
      e.preventDefault();
      e.stopImmediatePropagation();
      deleteRecording(recorder);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [recording, recorder]);

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    startedByPress.current = false;
    if (!mic || recording || e.button !== 0) return;
    startedByPress.current = true;
    press.current = { x: e.clientX, y: e.clientY, at: performance.now() };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    void recorder.start(true);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!press.current || recorder.phase !== 'hold') return;
    const dx = Math.min(0, e.clientX - press.current.x);
    const dy = Math.min(0, e.clientY - press.current.y);
    const sideways = -dx > -dy;
    follow(sideways ? dx : 0, sideways ? 0 : dy);
    if (sideways && dx < -CANCEL_PX) {
      press.current = null;
      navigator.vibrate?.(12);
      deleteRecording(recorder);
    } else if (!sideways && dy < -LOCK_PX) {
      press.current = null;
      navigator.vibrate?.(8);
      recorder.lock();
    }
  };

  const onPointerEnd = (e: React.PointerEvent) => {
    if (!press.current) return;
    const tap = performance.now() - press.current.at < TAP_MS;
    press.current = null;
    recorder.release();
    if (recorder.phase !== 'hold') return;
    if (tap || e.type === 'pointercancel' || recorder.seconds < SHORTEST_SECONDS) recorder.lock();
    else onSendVoice();
  };

  const onClick = (e: React.MouseEvent) => {
    if (!mic && !recording) return;
    e.preventDefault();
    // A key press has no click count.
    if (startedByPress.current && e.detail !== 0) return;
    if (recording) onSendVoice();
    else void recorder.start(false);
  };

  const label = recording && !holding ? 'Send voice message' : mic ? 'Record voice message' : 'Send';
  return (
    <Button
      ref={ref}
      type={mic || recording ? 'button' : 'submit'}
      size="iconSm"
      aria-label={label}
      title={label}
      data-composer-send
      disabled={!mic && !recording && !canSend}
      // Keeps the text field, and with it the phone's keyboard, as it is.
      onMouseDown={(e) => {
        if (mic) e.preventDefault();
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClick={onClick}
      onContextMenu={(e) => {
        if (mic || recording) e.preventDefault();
      }}
      style={holding ? { boxShadow: `0 0 0 ${4 + level * 16}px color-mix(in srgb, var(--badge) 22%, transparent)` } : undefined}
      className={cn(
        'relative z-10 grid shrink-0 place-items-center rounded-full select-none max-md:h-9 max-md:w-9 disabled:opacity-30',
        (mic || recording) && 'touch-none [-webkit-touch-callout:none]',
        holding && 'bg-badge text-badge-foreground hover:bg-badge active:scale-100'
      )}
    >
      <ArrowUp className={cn('h-[18px] w-[18px]', ICON, showMic && 'translate-y-1.5 scale-[0.4] opacity-0')} />
      <Mic aria-hidden="true" className={cn('h-[18px] w-[18px]', ICON, !showMic && 'scale-[0.4] opacity-0')} />
    </Button>
  );
};
