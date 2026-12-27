import type { Color, Fill } from '../deck';
import { ratio, round } from './units';

export function cssColor({ hex, alpha }: Color): string {
  if (alpha >= 100_000) return hex;
  const channel = (at: number) => parseInt(hex.slice(at, at + 2), 16);
  return `rgba(${channel(1)}, ${channel(3)}, ${channel(5)}, ${ratio(alpha)})`;
}

export function gradientCss({ angle, stops }: Extract<Fill, { type: 'gradient' }>): string {
  const places = stops.map(([place, color]) => `${cssColor(color)} ${round(ratio(place) * 100)}%`);
  // CSS counts from upwards, the deck from left to right.
  return `linear-gradient(${round(angle / 60_000 + 90)}deg, ${places.join(', ')})`;
}
