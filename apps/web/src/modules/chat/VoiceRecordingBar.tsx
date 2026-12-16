import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, Pause, Play } from 'lucide-react';
import { cn } from '../../lib/cn';
import { formatVoiceTime } from '../../lib/voiceMessage';
import { fitPeaks } from './state/voicePeaks';
import { stopVoice, useVoicePlaying } from './state/voicePlayer';
import { useRecorder, type VoicePhase, type VoiceRecorder } from './state/voiceRecorder';
import { VoiceWave } from './VoiceMessage';

const LIVE_BARS = 80;

const clock = (seconds: number) => formatVoiceTime(Math.floor(seconds));

/** What stands in the message field while recording: time, waveform, and how to stop or listen. */
export const VoiceRecordingBar: React.FC<{ recorder: VoiceRecorder; phase: VoicePhase }> = ({ recorder, phase }) => {
  useRecorder(recorder, (r) => r.version);
  if (phase === 'review') return recorder.take ? <VoiceReview recorder={recorder} /> : <div className={BAR} />;
  return (
    <div className={BAR} role="group" aria-label="Recording a voice message">
      <span aria-hidden="true" className="size-[9px] shrink-0 animate-pulse rounded-full bg-badge motion-reduce:animate-none" />
      <span className="w-[38px] shrink-0 text-sm tabular-nums max-md:text-base">{clock(recorder.seconds)}</span>
      {phase === 'hold' ? (
        <span
          data-voice-slide
          className="flex min-w-0 flex-1 items-center justify-center gap-1 text-sm whitespace-nowrap text-muted-foreground max-md:text-[15px]"
        >
          <ChevronLeft className="size-[17px]" aria-hidden="true" />
          Slide to cancel
        </span>
      ) : (
        <>
          <span
            aria-hidden="true"
            className="flex h-7 min-w-0 flex-1 items-center justify-end gap-0.5 overflow-hidden [mask-image:linear-gradient(90deg,transparent,#000_24px)]"
          >
            {recorder.levels.slice(-LIVE_BARS).map((level, i) => (
              <i
                key={Math.max(0, recorder.levels.length - LIVE_BARS) + i}
                className="w-[3px] shrink-0 rounded-full bg-foreground/75"
                style={{ height: 3 + level * 23 }}
              />
            ))}
          </span>
          <button
            type="button"
            aria-label="Stop and listen"
            title="Stop and listen"
            onClick={(e) => {
              // The button leaves with the recording; focus goes on to the player that takes its place.
              const form = e.currentTarget.closest('form');
              void recorder.review().then(() => form?.querySelector<HTMLElement>('[data-voice-play]')?.focus());
            }}
            className={cn(ICON, 'relative after:absolute after:-inset-1')}
          >
            <span className="size-3.5 rounded-[4px] bg-badge" />
          </button>
        </>
      )}
    </div>
  );
};

const BAR = 'absolute inset-y-0 right-11 left-0 flex items-center gap-2.5 pl-3.5 animate-in fade-in duration-150 motion-reduce:animate-none max-md:right-12';
const ICON =
  'grid size-8 shrink-0 cursor-pointer place-items-center rounded-full max-md:size-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

const REVIEW_BARS = 26;

/** Listen to the recording before it goes out. It has its own sound, apart from the timeline's player. */
const VoiceReview: React.FC<{ recorder: VoiceRecorder }> = ({ recorder }) => {
  const take = recorder.take!;
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);

  // One sound at a time, whichever was started last.
  const otherPlaying = useVoicePlaying();
  useEffect(() => {
    if (otherPlaying) audioRef.current?.pause();
  }, [otherPlaying]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const follow = () => {
      setAt(audioRef.current?.currentTime ?? 0);
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  return (
    <div className={cn(BAR, 'pl-1')} role="group" aria-label="Voice message, not sent yet">
      <audio
        ref={audioRef}
        src={take.url}
        onPlay={() => {
          stopVoice();
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setAt(0)}
      />
      <button
        type="button"
        aria-label={playing ? 'Pause' : 'Play'}
        data-voice-play
        onClick={() => {
          const audio = audioRef.current;
          if (playing) audio?.pause();
          else void audio?.play().catch(() => undefined);
        }}
        className={ICON}
      >
        {playing ? <Pause className="size-[19px] fill-current" /> : <Play className="size-[19px] fill-current" />}
      </button>
      <span className="min-w-0 max-w-[320px] flex-1">
        <VoiceWave peaks={fitPeaks(take.peaks, REVIEW_BARS)} played={at / take.seconds} />
      </span>
      <span className="ml-auto w-[38px] shrink-0 text-right text-sm text-muted-foreground tabular-nums max-md:text-[15px]">
        {formatVoiceTime(at > 0 ? take.seconds - at : take.seconds)}
      </span>
    </div>
  );
};
