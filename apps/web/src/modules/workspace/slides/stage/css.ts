import type { Color } from '../deck';
import { ratio } from './units';

export function cssColor({ hex, alpha }: Color): string {
  if (alpha >= 100_000) return hex;
  const channel = (at: number) => parseInt(hex.slice(at, at + 2), 16);
  return `rgba(${channel(1)}, ${channel(3)}, ${channel(5)}, ${ratio(alpha)})`;
}
