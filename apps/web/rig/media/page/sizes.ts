import type { PictureSize } from '../driver/protocol.ts';

/** The painted picture. Its height is also that of the top layer. */
export const SIZES: Record<PictureSize, { width: number; height: number; fps: number }> = {
  small: { width: 640, height: 360, fps: 15 },
  product: { width: 1280, height: 720, fps: 30 },
  screen: { width: 1920, height: 1080, fps: 15 },
};
