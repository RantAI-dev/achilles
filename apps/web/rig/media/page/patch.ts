/**
 * The patch of fine black and white stripes in the picture of a shared screen, and how much of it is
 * left in a received picture. Places are shares of the picture, so a smaller layer is read at the same
 * spot.
 */
export const PATCH = { left: 0.4, top: 0.5, width: 0.1, height: 0.1 };
/** What is read lies inside the patch, so that blur from around it does not count. */
export const READ = { left: 0.41, top: 0.52, width: 0.08, height: 0.06 };
export const STRIPE_PX = 2;

/**
 * 1 for the stripes as they were painted, 0 for flat grey: how much pixels two apart differ on
 * average, which for stripes of 2 px is black against white. `values` is one channel, row by row.
 */
export function contrastOf(values: ArrayLike<number>, width: number, height: number): number {
  if (width <= STRIPE_PX || height < 1) return 0;
  let sum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = y * width; x < (y + 1) * width - STRIPE_PX; x++) sum += Math.abs(values[x + STRIPE_PX]! - values[x]!);
  }
  return sum / ((width - STRIPE_PX) * height * 255);
}
