import { readStrip, type StripReading } from '../signal/strip.ts';
import { contrastOf, READ } from './patch.ts';

// The strip of a picture of 320x180, the smallest layer. Its cells are 16 pixels wide there.
const WIDTH = 320;
const HEIGHT = 180;
const STRIP = 32;

let pen: CanvasRenderingContext2D | undefined;
const luma = new Uint8Array(WIDTH * STRIP);

/**
 * Reads the strip of the picture a video shows right now. It costs the main thread a millisecond or
 * two per picture. With many videos it has to move to a worker, which is why it is one function.
 */
export function readPicture(video: HTMLVideoElement, width: number, height: number): StripReading | null {
  pen ??= Object.assign(document.createElement('canvas'), { width: WIDTH, height: STRIP })
    .getContext('2d', { willReadFrequently: true, alpha: false }) as CanvasRenderingContext2D;
  pen.drawImage(video, 0, 0, width, (height * STRIP) / HEIGHT, 0, 0, WIDTH, STRIP);
  const { data } = pen.getImageData(0, 0, WIDTH, STRIP);
  // The strip is black and white, so one colour says as much as all three.
  for (let i = 0; i < luma.length; i++) luma[i] = data[i * 4 + 1]!;
  return readStrip(luma, WIDTH, WIDTH, HEIGHT);
}

let patch: CanvasRenderingContext2D | undefined;

/** The contrast of the patch of stripes, from the decoded pixels themselves: nothing is scaled. */
export function readContrast(video: HTMLVideoElement, width: number, height: number): number {
  const [x, y, wide, high] = [READ.left * width, READ.top * height, READ.width * width, READ.height * height].map(
    Math.round,
  ) as [number, number, number, number];
  patch ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true, alpha: false })!;
  if (patch.canvas.width !== wide || patch.canvas.height !== high) Object.assign(patch.canvas, { width: wide, height: high });
  patch.drawImage(video, x, y, wide, high, 0, 0, wide, high);
  const { data } = patch.getImageData(0, 0, wide, high);
  return contrastOf(Uint8Array.from({ length: wide * high }, (_, i) => data[i * 4 + 1]!), wide, high);
}
