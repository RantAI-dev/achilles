import type { Source } from '../types.ts';
import type { Ear, PageAudio } from './audio.ts';
import type { Emit } from './emit.ts';
import { layTiles, type Tile } from './tiles.ts';
import { watchVideo, type Eye } from './watch.ts';

/** Everything a page receives and measures, and the known faults of its receiving side. */
export function startWatching(who: string, audio: PageAudio, emit: Emit, count: number) {
  const places = layTiles(count, { width: innerWidth, height: innerHeight });
  const taken = new Set<Tile>();
  const eyes = new Set<Eye>();
  const ears = new Set<Ear>();

  return {
    /** Shows a video in a place of its own. The returned function takes it away. */
    see(from: string, source: Source, attach: (video: HTMLVideoElement) => () => void): () => void {
      const place = places.find((each) => !taken.has(each));
      if (!place) throw new Error(`${who} has places for ${count} videos only`);
      taken.add(place);
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.style.cssText =
        `position:fixed;left:${place.left}px;top:${place.top}px;width:${place.width}px;height:${place.height}px`;
      document.body.append(video);
      const detach = attach(video);
      const eye = watchVideo(video, who, from, source, emit);
      eyes.add(eye);
      return () => {
        eye.stop();
        eyes.delete(eye);
        detach();
        video.remove();
        taken.delete(place);
      };
    },
    hear(from: string, source: Source, track: MediaStreamTrack): () => void {
      const ear = audio.ear(track, from, source);
      ears.add(ear);
      return () => {
        ear.stop();
        ears.delete(ear);
      };
    },
    hide: (ms: number) => eyes.forEach((eye) => eye.hide(ms)),
    silence: (ms: number) => ears.forEach((ear) => ear.silence(ms)),
    delay: (ms: number) => ears.forEach((ear) => ear.delay(ms)),
  };
}

export type Watching = ReturnType<typeof startWatching>;
