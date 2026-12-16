import { useEffect, useState } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export const VOICE_BARS = 34;
const QUIET = 0.1;

/** Loudness over time as `count` bars between 0.1 and 1, the loudest always full height. */
export function fitPeaks(levels: ArrayLike<number>, count = VOICE_BARS): number[] {
  if (levels.length === 0) return Array<number>(count).fill(QUIET);
  const bars = Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * levels.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / count));
    let sum = 0;
    for (let n = from; n < to; n += 1) sum += levels[n] * levels[n];
    return Math.sqrt(sum / (to - from));
  });
  const loudest = Math.max(...bars, 0.01);
  return bars.map((bar) => Math.max(QUIET, bar / loudest));
}

/**
 * A waveform is drawn from the real sound only for a message up to this size and length: decoding
 * a file takes a lot of memory (15 minutes is about 80 MB of samples), so a longer one keeps the
 * flat bars until it is played.
 */
export const PEAKS_MAX_BYTES = 2 * 1024 * 1024;
export const PEAKS_MAX_SECONDS = 5 * 60;

const known = new Map<string, number[]>();
/** Messages whose sound could not be fetched or decoded; asking again would fail the same way. */
const failed = new Set<string>();
registerStoreReset(() => {
  known.clear();
  failed.clear();
});

/** Whether the message's bytes are worth fetching and decoding just for its waveform. */
export function canDrawPeaks(blobId: string, sizeBytes: number, seconds: number): boolean {
  return (
    !known.has(blobId) && !failed.has(blobId) && sizeBytes <= PEAKS_MAX_BYTES && seconds <= PEAKS_MAX_SECONDS
  );
}

export function markPeaksFailed(blobId: string): void {
  failed.add(blobId);
}

/** The recorder measured these while recording, so the sender's own bubble is never flat first. */
export function rememberPeaks(blobId: string, peaks: number[]): void {
  known.set(blobId, peaks);
}

async function readPeaks(url: string): Promise<number[]> {
  const bytes = await (await fetch(url)).arrayBuffer();
  const sound = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(bytes);
  return fitPeaks(sound.getChannelData(0));
}

/** The message's waveform, or `null` until it is known (and for good where the browser cannot decode it). */
export function useVoicePeaks(blobId: string, url: string | undefined): number[] | null {
  const [, refresh] = useState(0);
  const peaks = known.get(blobId) ?? null;
  const missing = peaks === null && !failed.has(blobId);
  useEffect(() => {
    if (!url || !missing || typeof OfflineAudioContext === 'undefined') return;
    let live = true;
    void readPeaks(url).then(
      (next) => {
        if (!live) return;
        known.set(blobId, next);
        refresh((n) => n + 1);
      },
      () => {
        failed.add(blobId);
      }
    );
    return () => {
      live = false;
    };
  }, [blobId, url, missing]);
  return peaks;
}
