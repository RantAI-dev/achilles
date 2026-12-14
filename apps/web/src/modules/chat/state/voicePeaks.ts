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

const known = new Map<string, number[]>();
registerStoreReset(() => known.clear());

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
  const missing = peaks === null;
  useEffect(() => {
    if (!url || !missing || typeof OfflineAudioContext === 'undefined') return;
    let live = true;
    void readPeaks(url).then(
      (next) => {
        if (!live) return;
        known.set(blobId, next);
        refresh((n) => n + 1);
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [blobId, url, missing]);
  return peaks;
}
