/**
 * A rounded number next to its limit, with as many further digits as it takes to be on the same side
 * of the limit as the number itself. 4000.4 next to a limit of 4000 would read as inside.
 */
export function besideLimit(rounded: string, value: number, limit: number): string {
  let digits = rounded.split('.')[1]?.length ?? 0;
  let text = rounded;
  while (Number(text) > limit !== value > limit && digits < 100) text = value.toFixed(++digits);
  return text;
}
