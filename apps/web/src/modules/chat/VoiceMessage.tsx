import React, { useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import type { Attachment } from '../../api/clients/chat';
import { cn } from '../../lib/cn';
import { formatVoiceTime } from '../../lib/voiceMessage';
import { useAttachmentDownload } from './state/useChat';
import { markVoiceHeard, useVoiceHeard } from './state/voiceHeard';
import { canDrawPeaks, markPeaksFailed, useVoicePeaks, VOICE_BARS } from './state/voicePeaks';
import { nextVoiceRate, pauseVoice, playVoice, seekVoice, unlockVoice, useVoicePlayback } from './state/voicePlayer';

const EASE = 'duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none';
const FLAT = Array<number>(VOICE_BARS).fill(0.1);

/** A voice message's bars; `played` is the share already heard, from 0 to 1. */
export const VoiceWave: React.FC<{ peaks: readonly number[] | null; played?: number }> = ({ peaks, played = 0 }) => (
  <span className="flex h-7 w-full items-center justify-between" aria-hidden="true">
    {(peaks ?? FLAT).map((peak, i) => (
      <i
        key={i}
        className={cn(
          'w-[3px] shrink-0 rounded-full transition-[height,background-color]',
          EASE,
          played > 0 && i / (peaks ?? FLAT).length <= played ? 'bg-primary' : 'bg-foreground/25'
        )}
        style={{ height: Math.round(3 + peak * 23) }}
      />
    ))}
  </span>
);

export const VOICE_GRID = '-ml-[5px] grid w-[242px] max-w-full grid-cols-[42px_minmax(0,1fr)] items-center gap-x-2.5';
export const VOICE_ROUND = 'relative grid size-[42px] place-items-center rounded-full';
export const VOICE_TIME_ROW =
  'col-start-2 flex h-[18px] items-center gap-1.5 text-[13px] leading-[18px] text-muted-foreground tabular-nums';

interface VoiceMessageProps {
  conversationId: string;
  attachment: Attachment;
  seconds: number;
  senderId: string;
  sentAt: string;
  isSelf: boolean;
  userId: string;
}

/** The message right below, when the same person left another voice message that was not heard yet. */
function playNext(from: HTMLElement | null, senderId: string): void {
  const message = from?.closest('[data-message-id]');
  const panel = message?.closest('aside, main, [role="dialog"]') ?? document.body;
  const all = Array.from(panel.querySelectorAll('[data-message-id]'));
  const next = message ? all[all.indexOf(message) + 1] : undefined;
  next?.querySelector<HTMLButtonElement>(`[data-voice-unheard="${CSS.escape(senderId)}"]`)?.click();
}

/** A voice message in the timeline: play or pause, the waveform to jump in, the time and the speed. */
export const VoiceMessage: React.FC<VoiceMessageProps> = ({
  conversationId,
  attachment,
  seconds,
  senderId,
  sentAt,
  isSelf,
  userId,
}) => {
  const { blobId } = attachment;
  const root = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(typeof IntersectionObserver === 'undefined');
  /** True from the first press on Play: from then on the sound is loaded for playing. */
  const [asked, setAsked] = useState(false);
  /** Where to start once the sound has arrived, for a press that came before it. */
  const [wanted, setWanted] = useState<number | null>(null);

  // The waveform is drawn from the real sound only for a bubble that is on screen, and only for a short one.
  const drawable = canDrawPeaks(blobId, attachment.sizeBytes, seconds);
  const download = useAttachmentDownload(conversationId, blobId, { enabled: asked || (inView && drawable) });
  const url = download.data;
  const peaks = useVoicePeaks(blobId, drawable ? url : undefined);
  const playback = useVoicePlayback(blobId);
  const heard = useVoiceHeard(userId, blobId, sentAt);
  const unheard = !isSelf && !heard;
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const node = root.current;
    if (inView || !node) return;
    const watch = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setInView(true);
    }, { rootMargin: '200px' });
    watch.observe(node);
    return () => watch.disconnect();
  }, [inView]);

  const failedLoad = download.isError && !download.isFetching;
  useEffect(() => {
    if (!failedLoad) return;
    // A download that only wanted the waveform does not try again for this message.
    if (!asked) markPeaksFailed(blobId);
    setWanted(null);
  }, [failedLoad, asked, blobId]);

  const playing = playback?.playing ?? false;
  const loading = wanted !== null && !playback;
  const at = playback?.at ?? 0;

  const play = (from?: number) => {
    if (!url) {
      // Inside the press: start the shared element now, the sound follows when it has arrived.
      unlockVoice();
      setAsked(true);
      setWanted(from ?? 0);
      if (download.isError) void download.refetch();
      return;
    }
    const onStart = () => !isSelf && markVoiceHeard(userId, blobId);
    playVoice({ id: blobId, url, seconds, onStart, onEnd: () => playNext(buttonRef.current, senderId) }, from);
  };
  useEffect(() => {
    if (!url || wanted === null) return;
    const from = wanted;
    setWanted(null);
    play(from);
  });

  const timeAt = (e: React.PointerEvent | React.MouseEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - box.left) / (box.width || 1))) * seconds;
  };

  return (
    <div ref={root} className={VOICE_GRID}>
      <button
        ref={buttonRef}
        type="button"
        data-voice-unheard={unheard ? senderId : undefined}
        onClick={() => (playing ? pauseVoice() : loading ? setWanted(null) : play())}
        aria-label={playing ? 'Pause' : loading ? 'Loading, press to cancel' : `Play voice message, ${formatVoiceTime(seconds)}${unheard ? ', not played yet' : ''}`}
        className={cn(
          VOICE_ROUND,
          'cursor-pointer transition-[transform,background-color,color] active:scale-[0.93] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          EASE,
          playing || loading ? 'bg-primary text-primary-foreground' : 'bg-background text-foreground dark:bg-white/12'
        )}
      >
        <Play className={cn('col-start-1 row-start-1 ml-0.5 size-[19px] fill-current transition-[transform,opacity]', EASE, playing || loading ? 'scale-50 opacity-0' : '')} />
        <Pause className={cn('col-start-1 row-start-1 size-[19px] fill-current transition-[transform,opacity]', EASE, !playing && !loading && 'scale-50 opacity-0')} />
      </button>

      {playback ? (
        <div
          role="slider"
          tabIndex={0}
          aria-label="Position in the voice message"
          aria-valuemin={0}
          aria-valuemax={seconds}
          aria-valuenow={Math.round(at)}
          aria-valuetext={`${formatVoiceTime(at)} of ${formatVoiceTime(seconds)}`}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture?.(e.pointerId);
            seekVoice(timeAt(e));
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) seekVoice(timeAt(e));
          }}
          onKeyDown={(e) => {
            const to: Record<string, number> = {
              ArrowRight: at + 2,
              ArrowUp: at + 2,
              ArrowLeft: at - 2,
              ArrowDown: at - 2,
              PageUp: at + 10,
              PageDown: at - 10,
              Home: 0,
              End: seconds,
            };
            if (!(e.key in to)) return;
            e.preventDefault();
            seekVoice(to[e.key]);
          }}
          className="min-w-0 cursor-pointer touch-pan-y rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <VoiceWave peaks={peaks} played={at / seconds} />
        </div>
      ) : (
        // The play button is the keyboard's way in; a tap here starts at that point.
        <div onClick={(e) => play(timeAt(e))} className="min-w-0 cursor-pointer">
          <VoiceWave peaks={peaks} />
        </div>
      )}

      <div className={VOICE_TIME_ROW}>
        <span>{formatVoiceTime(playback ? seconds - at : seconds)}</span>
        {!isSelf && (
          <span
            aria-hidden="true"
            className={cn('size-[7px] rounded-full bg-badge transition-[transform,opacity]', EASE, heard && 'scale-[0.3] opacity-0')}
          />
        )}
        {asked && failedLoad && <span className="text-destructive">Couldn&apos;t load</span>}
        <button
          type="button"
          onClick={nextVoiceRate}
          tabIndex={playback ? undefined : -1}
          aria-hidden={playback ? undefined : true}
          aria-label={`Playback speed, ${playback?.rate ?? 1}×`}
          className={cn(
            'relative -my-1.5 -mr-1 ml-auto h-[26px] w-[42px] cursor-pointer rounded-full bg-foreground/9 text-[12.5px] font-semibold text-foreground transition-opacity after:absolute after:-inset-x-1.5 after:-inset-y-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
            EASE,
            !playback && 'pointer-events-none opacity-0'
          )}
        >
          {playback?.rate ?? 1}×
        </button>
      </div>
    </div>
  );
};
