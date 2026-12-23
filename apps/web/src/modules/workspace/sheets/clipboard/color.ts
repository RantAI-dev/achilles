import { fromHsl, fromHwb, fromLab, fromLinear, fromOklab, fromP3, type Rgb } from './colorSpaces';
import { NAMED_COLORS } from './namedColors';

const MAX_COLOR_TEXT = 100;
const NUMBER = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(%|deg|rad|turn|grad)?$/;
const TURN: Record<string, number> = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 };

interface Color { rgb: Rgb; alpha: number }
interface Part { value: number; unit: string }

/** A percentage is a share of `full`. */
const scaled = ({ value, unit }: Part, full: number, plain = 1) => (unit === '%' ? (value / 100) * full : value / plain);
const degrees = ({ value, unit }: Part) => value * (TURN[unit] ?? 1);
const clip = (v: number) => Math.min(1, Math.max(0, v));

function parts(words: string[]): Part[] | null {
  const read: Part[] = [];
  for (const word of words) {
    const match = word === 'none' ? ['', '0', ''] : NUMBER.exec(word);
    if (!match) return null;
    read.push({ value: Number(match[1]), unit: match[2] ?? '' });
  }
  return read;
}

function rgbOf(name: string, p: Part[]): Rgb | null {
  const share = (i: number) => scaled(p[i], 1, 100);
  switch (name) {
    case 'rgb':
    case 'rgba':
      return [scaled(p[0], 1, 255), scaled(p[1], 1, 255), scaled(p[2], 1, 255)];
    case 'hsl':
    case 'hsla':
      return fromHsl(degrees(p[0]), clip(share(1)), clip(share(2)));
    case 'hwb':
      return fromHwb(degrees(p[0]), clip(share(1)), clip(share(2)));
    case 'oklab':
      return fromOklab(scaled(p[0], 1), scaled(p[1], 0.4), scaled(p[2], 0.4));
    case 'oklch': {
      const angle = (degrees(p[2]) * Math.PI) / 180;
      const chroma = scaled(p[1], 0.4);
      return fromOklab(scaled(p[0], 1), chroma * Math.cos(angle), chroma * Math.sin(angle));
    }
    case 'lab':
      return fromLab(scaled(p[0], 100), scaled(p[1], 125), scaled(p[2], 125));
    case 'lch': {
      const angle = (degrees(p[2]) * Math.PI) / 180;
      const chroma = scaled(p[1], 150);
      return fromLab(scaled(p[0], 100), chroma * Math.cos(angle), chroma * Math.sin(angle));
    }
    default:
      return null;
  }
}

const SPACES: Record<string, (rgb: Rgb) => Rgb> = { srgb: (rgb) => rgb, 'srgb-linear': fromLinear, 'display-p3': fromP3 };

function fromFunction(name: string, inside: string): Color | null {
  const words = inside.split(/[\s,/]+/).filter(Boolean);
  const space = name === 'color' ? words.shift() ?? '' : null;
  const read = parts(words);
  if (!read || read.length < 3 || read.length > 4) return null;
  let rgb: Rgb | null;
  if (space === null) rgb = rgbOf(name, read);
  else {
    if (!Object.hasOwn(SPACES, space)) return null;
    rgb = SPACES[space]([scaled(read[0], 1), scaled(read[1], 1), scaled(read[2], 1)]);
  }
  if (!rgb || !rgb.every(Number.isFinite)) return null;
  return { rgb, alpha: read[3] ? clip(scaled(read[3], 1)) : 1 };
}

function fromHex(hex: string): Color | null {
  if (!/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) return null;
  const long = hex.length < 6 ? [...hex].map((c) => c + c).join('') : hex;
  const byte = (at: number) => parseInt(long.slice(at, at + 2), 16) / 255;
  return { rgb: [byte(0), byte(2), byte(4)], alpha: long.length === 8 ? byte(6) : 1 };
}

function parseColor(text: string): Color | null {
  if (text.length > MAX_COLOR_TEXT) return null;
  const value = text.trim().toLowerCase();
  if (value === 'transparent') return { rgb: [0, 0, 0], alpha: 0 };
  if (value.startsWith('#')) return fromHex(value.slice(1));
  const open = value.indexOf('(');
  if (open > 0 && value.endsWith(')')) return fromFunction(value.slice(0, open), value.slice(open + 1, -1));
  const named = NAMED_COLORS.get(value);
  return named ? fromHex(named) : null;
}

/** Whether a CSS value is a colour, also one that shows nothing. */
export const isColor = (text: string): boolean => text.toLowerCase() === 'windowtext' || parseColor(text) !== null;

/** The stored form `#RRGGBB`: half transparent is mixed with white, fully transparent is no colour. */
export function storedColor(text: string): string | undefined {
  const color = parseColor(text);
  if (!color || color.alpha <= 0) return undefined;
  const hex = color.rgb.map((channel) => {
    const mixed = clip(channel) * color.alpha + (1 - color.alpha);
    return Math.round(mixed * 255).toString(16).padStart(2, '0');
  });
  return `#${hex.join('').toUpperCase()}`;
}
