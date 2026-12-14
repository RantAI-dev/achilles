import React from 'react';
import { AlertCircle, Loader2, Play } from 'lucide-react';
import { cn } from '../../lib/cn';
import { formatVoiceTime } from '../../lib/voiceMessage';
import { BUBBLE_ENTER_SELF_CLASS } from './MessageBubble';
import { retryVoice, type OutgoingVoice } from './state/voiceOutbox';
import { VOICE_GRID, VOICE_ROUND, VOICE_TIME_ROW, VoiceWave } from './VoiceMessage';

interface VoiceFrameProps {
  seconds: number;
  peaks: readonly number[];
  /** Shows the spinner in the play button while the message is on its way. */
  busy: boolean;
}

/** A voice message that is not sent yet: the same look, with nothing to press. */
export const VoiceFrame: React.FC<VoiceFrameProps> = ({ seconds, peaks, busy }) => (
  <div role="group" aria-label={`Voice message, ${formatVoiceTime(seconds)}`} className={VOICE_GRID}>
    <span className={cn(VOICE_ROUND, 'bg-background dark:bg-white/12')}>
      {busy ? <Loader2 className="size-[18px] animate-spin" /> : <Play className="ml-0.5 size-[19px] fill-current" />}
    </span>
    <VoiceWave peaks={peaks} />
    <span className={VOICE_TIME_ROW}>{formatVoiceTime(seconds)}</span>
  </div>
);

/** The voice messages being uploaded, at the end of a timeline. */
export const OutgoingVoices: React.FC<{ items: readonly OutgoingVoice[] }> = ({ items }) => {
  if (items.length === 0) return null;
  return (
    <div className="space-y-2">
      {items.map((item) => (
        <div key={item.key} data-testid="outgoing-voice" className="flex flex-col items-end gap-1">
          <div className={cn(BUBBLE_ENTER_SELF_CLASS, 'max-w-[85%] rounded-2xl bg-bubble-own px-[13px] py-2')}>
            <VoiceFrame seconds={item.seconds} peaks={item.peaks} busy={!item.failed} />
          </div>
          {item.failed ? (
            <div role="alert" className="flex items-center gap-1.5 text-xs text-destructive">
              <AlertCircle className="size-3.5" aria-hidden="true" />
              Not sent.
              <button
                type="button"
                onClick={() => retryVoice(item.key)}
                className="relative cursor-pointer rounded font-semibold after:absolute after:-inset-x-2 after:-inset-y-3 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                Try again
              </button>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">Sending…</span>
          )}
        </div>
      ))}
    </div>
  );
};
