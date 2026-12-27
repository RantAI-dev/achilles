import type { Commands } from '../driver/protocol.ts';
import type { Source } from '../types.ts';
import type { PageAudio, Voice } from './audio.ts';
import type { Emit } from './emit.ts';
import { startPainting, type Painter } from './paint.ts';
import { isPicture } from '../signal/people.ts';

type Wanted = Pick<Commands['publish']['needs'], 'source' | 'person' | 'size' | 'marker'>;

/** The made-up camera, microphone and screen of one page. */
export function startSending(who: string, audio: PageAudio, emit: Emit) {
  const running = new Map<Source, { stop(): void }>();
  const painters = new Map<Source, Painter>();
  const voices = new Map<Source, Voice>();

  function stop(source: Source) {
    running.get(source)?.stop();
    running.delete(source);
    painters.delete(source);
    voices.delete(source);
  }
  return {
    start({ source, person, size = 'small', marker = false }: Wanted): MediaStreamTrack {
      stop(source);
      if (!isPicture(source)) {
        const voice = audio.voice(source, person, marker);
        running.set(source, voice);
        voices.set(source, voice);
        return voice.track;
      }
      const painter = startPainting({ who, source, person, size, marker }, emit);
      running.set(source, painter);
      painters.set(source, painter);
      return painter.track;
    },
    stop,
    stopAll: () => [...running.keys()].forEach(stop),
    talk(on: boolean) {
      const voice = voices.get('microphone');
      if (!voice) throw new Error(`${who} has no microphone`);
      voice.talk(on);
    },
    /** Known fault: paints nothing for this long. */
    rest: (ms: number) => painters.forEach((painter) => painter.rest(ms)),
  };
}

export type Sending = ReturnType<typeof startSending>;
