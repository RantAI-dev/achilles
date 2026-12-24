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
  const shown = new Map<string, { video: HTMLVideoElement; place: Tile }>();
  const sized = ({ width, height }: Tile, share: number) => `width:${width * share}px;height:${height * share}px`;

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
        `position:fixed;left:${place.left}px;top:${place.top}px;${sized(place, 1)}`;
      document.body.append(video);
      const detach = attach(video);
      const eye = watchVideo(video, who, from, source, emit);
      eyes.add(eye);
      const name = `${from} ${source}`;
      shown.set(name, { video, place });
      return () => {
        eye.stop();
        eyes.delete(eye);
        if (shown.get(name)?.video === video) shown.delete(name);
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
    show(from: string, source: Source, half: boolean) {
      const found = shown.get(`${from} ${source}`);
      if (!found) throw new Error(`${who} is not shown ${source} of ${from}`);
      found.video.style.cssText += `;${sized(found.place, half ? 0.5 : 1)}`;
    },
    hide: (ms: number) => eyes.forEach((eye) => eye.hide(ms)),
    silence: (ms: number) => ears.forEach((ear) => ear.silence(ms)),
    delay: (ms: number) => ears.forEach((ear) => ear.delay(ms)),
  };
}

export type Watching = ReturnType<typeof startWatching>;
