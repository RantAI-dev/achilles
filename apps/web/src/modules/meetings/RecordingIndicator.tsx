import React, { useEffect, useState } from 'react';
import { cn } from '../../lib/cn';
import type { EffectiveActiveRecording } from './state/recordingState';

/** `MM:SS`, or `H:MM:SS` once the recording has run for an hour. */
export function formatElapsedClock(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const seconds = safe % 60;
  const minutes = Math.floor(safe / 60) % 60;
  const hours = Math.floor(safe / 3600);
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  return `${String(minutes).padStart(2, '0')}:${ss}`;
}

interface RecordingIndicatorProps {
  recording: EffectiveActiveRecording;
}

/**
 * The REC mark every connected person sees from `starting` onward, inside the fullscreen stage.
 * Elapsed time computes from the server `startedAt`, so late joiners and reconnects agree at once.
 * The ticking clock carries no live region: screen readers hear state changes via the label only.
 */
export const RecordingIndicator: React.FC<RecordingIndicatorProps> = ({ recording }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const startedAt = recording.startedAt;
  const status = recording.status;

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, status]);

  if (!recording.isActive) return null;

  const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const elapsedSeconds = Number.isNaN(startedMs) ? 0 : Math.max(0, (nowMs - startedMs) / 1000);
  const clock = formatElapsedClock(elapsedSeconds);
  const stopping = status === 'stopping';
  const pulsing = status === 'starting' || status === 'recording';

  return (
    <span
      role="img"
      aria-label={stopping ? 'Recording stopping' : 'Recording in progress'}
      className="inline-flex items-center gap-1.5 rounded-md bg-zinc-950/80 px-2.5 py-1 text-xs font-medium text-zinc-100 ring-1 ring-white/20"
    >
      <span
        aria-hidden="true"
        className={cn('h-2 w-2 rounded-full bg-destructive', pulsing && 'animate-pulse motion-reduce:animate-none')}
      />
      <span aria-hidden="true" className="font-semibold tracking-wide">
        REC
      </span>
      <span aria-hidden="true" className="tabular-nums">
        {stopping ? `${clock} · Stopping` : clock}
      </span>
    </span>
  );
};
