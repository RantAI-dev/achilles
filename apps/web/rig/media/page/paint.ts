import type { PictureSize } from '../driver/protocol.ts';
import { numberOf } from '../signal/people.ts';
import { encodeStrip, stripRects } from '../signal/strip.ts';
import type { PersonNo, Source } from '../types.ts';
import { nextBeat } from './beat.ts';
import { hueOf, MARKER_COLOR } from './colors.ts';
import type { Emit } from './emit.ts';
import { screenPage } from './screenPage.ts';
import { SIZES } from './sizes.ts';

const SHAPES = 40;

export interface Painter {
  track: MediaStreamTrack;
  /** Known fault: paints nothing for this long. */
  rest(ms: number): void;
  stop(): void;
}

export function startPainting(
  given: { who: string; source: Source; person: PersonNo; size: PictureSize; marker: boolean },
  emit: Emit,
): Painter {
  const { who, source, marker } = given;
  const { width, height, fps } = SIZES[given.size];
  const number = numberOf(given.person, source);
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  canvas.style.cssText = 'position:fixed;right:0;bottom:0;width:64px;height:36px';
  document.body.append(canvas);
  const pen = canvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D;
  let count = 0;
  let restUntil = 0;
  const text = given.size === 'screen' ? screenPage(pen, width, height) : null;

  function shapes() {
    const unit = width / 640;
    pen.fillStyle = `hsl(${hueOf(count)} 60% 45%)`;
    pen.fillRect(0, 0, width, height);
    for (let i = 0; i < SHAPES; i++) {
      pen.fillStyle = `hsl(${hueOf(i * 40 + count * 3)} 80% 60%)`;
      const x = (i * 97 + count * (3 + (i % 5))) % 640;
      const y = (i * 53 + count * 2) % 360;
      pen.fillRect(x * unit, y * unit, 50 * unit, 40 * unit);
    }
  }
  function paint() {
    const stamp = Date.now();
    if (stamp < restUntil) return;
    count++;
    if (marker) {
      pen.fillStyle = MARKER_COLOR;
      pen.fillRect(0, 0, width, height);
    } else {
      if (text) text(stamp);
      else shapes();
      for (const rect of stripRects(encodeStrip(stamp, number), width, height)) {
        pen.fillStyle = rect.color;
        pen.fillRect(rect.x, rect.y, rect.width, rect.height);
      }
    }
    emit({ k: 'painted', t: stamp, who, source, stamp });
  }

  paint();
  // Without a number: a rate given here drops pictures that a timer of the same rate paints.
  const track = canvas.captureStream().getVideoTracks()[0] as MediaStreamTrack;
  // A captured screen is encoded as one by the browser itself. A canvas has to say that it is one.
  if (text) track.contentHint = 'detail';
  const period = 1000 / fps;
  let due = performance.now();
  let timer = 0;
  const wait = () => {
    due = nextBeat(due, performance.now(), period);
    timer = window.setTimeout(() => {
      paint();
      wait();
    }, due - performance.now());
  };
  wait();
  return {
    track,
    rest: (ms) => void (restUntil = Date.now() + ms),
    stop() {
      clearTimeout(timer);
      track.stop();
      canvas.remove();
    },
  };
}
