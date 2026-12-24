import type { Source } from '../types.ts';
import type { Emit } from './emit.ts';
import { pictureHole } from './hide.ts';
import { readContrast, readPicture } from './readPicture.ts';

export interface Eye {
  /** Known fault: keeps pictures from the instrument for this long. */
  hide(ms: number): void;
  stop(): void;
}

/** Reports every picture the element shows. One that is decoded and never shown is not reported. */
export function watchVideo(video: HTMLVideoElement, viewer: string, from: string, source: Source, emit: Emit): Eye {
  const hole = pictureHole((hidden) => {
    emit({ k: 'state', t: Date.now(), who: viewer, name: 'fault', detail: { kind: 'hide', from, source, ...hidden } });
  });
  let stopped = false;
  const onPicture = (_now: number, { presentationTime, presentedFrames, width, height }: VideoFrameCallbackMetadata) => {
    if (stopped) return;
    video.requestVideoFrameCallback(onPicture);
    // `performance.timeOrigin` is not used: a clock that was set since the page began would shift it.
    const t = presentationTime + Date.now() - performance.now();
    if (hole.hides(t)) return;
    const reading = readPicture(video, width, height);
    emit({
      k: 'picture', t, viewer, from, source, width, height, presented: presentedFrames,
      stamp: reading?.stamp ?? null,
      saw: reading?.person ?? null,
      ...(source === 'screen_share' ? { contrast: readContrast(video, width, height) } : {}),
    });
  };
  video.requestVideoFrameCallback(onPicture);
  return { hide: hole.ask, stop: () => void (stopped = true) };
}
