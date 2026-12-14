import React from 'react';
import { ChevronUp, Lock, MicOff, Trash2, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';

const EASE = 'ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:animate-none motion-reduce:transition-none';

/** Shown over the held button: slide up to let go and keep recording. */
export const VoiceLockHint: React.FC = () => (
  <div
    data-voice-lock
    aria-hidden="true"
    className={cn(
      'pointer-events-none absolute right-[3px] bottom-[calc(100%+12px)] flex h-[82px] w-10 animate-in flex-col items-center justify-between rounded-full bg-popover pt-[11px] pb-2 text-muted-foreground shadow-(--bar-shadow) duration-200 fade-in slide-in-from-bottom-3',
      EASE
    )}
  >
    <Lock className="size-[19px]" />
    <ChevronUp className="size-[19px] animate-bounce motion-reduce:animate-none" />
  </div>
);

const PROBLEM = {
  blocked: {
    title: 'Microphone is blocked',
    text: 'Allow it for this site in your browser settings, then try again.',
  },
  missing: { title: 'No microphone found', text: 'Connect a microphone, then try again.' },
  failed: { title: 'The recording did not start', text: 'Close other apps that use the microphone, then try again.' },
};

export const VoiceProblem: React.FC<{ problem: keyof typeof PROBLEM; onClose: () => void }> = ({ problem, onClose }) => (
  <div
    role="alert"
    className={cn(
      'absolute inset-x-0 bottom-[calc(100%+8px)] z-10 ml-auto flex max-w-[420px] animate-in items-start gap-[11px] rounded-[18px] bg-popover py-3 pr-1 pl-3.5 text-sm leading-5 text-popover-foreground shadow-(--bar-shadow) duration-200 fade-in slide-in-from-bottom-2 max-md:text-[15px]',
      EASE
    )}
  >
    <MicOff className="size-5 shrink-0 text-destructive" aria-hidden="true" />
    <p className="flex-1">
      <span className="block font-semibold">{PROBLEM[problem].title}</span>
      {PROBLEM[problem].text}
    </p>
    <button
      type="button"
      aria-label="Dismiss"
      onClick={onClose}
      className="-my-2.5 grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <X className="size-[17px]" />
    </button>
  </div>
);

/** Takes the place of the + button once the recording goes on by itself. */
export const VoiceTrashButton: React.FC<{ onDelete: () => void }> = ({ onDelete }) => (
  <Button
    variant="ghost"
    size="iconSm"
    aria-label="Delete recording"
    title="Delete recording"
    onClick={onDelete}
    className="h-10 w-10 shrink-0 animate-in rounded-full bg-muted text-destructive duration-200 zoom-in-75 fade-in motion-reduce:animate-none max-md:h-[46px] max-md:w-[46px] max-md:bg-background/80 max-md:shadow-(--float-shadow-sm) max-md:backdrop-blur-xl max-md:[&_svg]:size-[22px]"
  >
    <Trash2 className="h-[18px] w-[18px]" />
  </Button>
);
