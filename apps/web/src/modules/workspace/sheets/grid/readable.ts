/** Which colour a cell's text is shown in, so that it reads on what is behind it in either theme. */
export type Rgb = [number, number, number];

/** Below this a chosen colour is taken as invisible and replaced on screen. */
const READABLE = 2;

const channel = (value: number) => Math.min(255, Math.max(0, Math.round(value)));
const encode = (linear: number) =>
  channel(255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));

function fromOklch(lightness: number, chroma: number, hue: number): Rgb {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Hex, `rgb()` and `oklch()`, which is what the theme and the style table hold. Alpha is dropped. */
export function parseColor(css: string): Rgb | null {
  const value = css.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as Rgb;
  }
  const call = /^(rgba?|oklch)\(([^)]*)\)$/.exec(value);
  if (!call) return null;
  const parts = call[2].split('/')[0].split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const numbers = parts.slice(0, 3).map((part, i) => {
    const number = parseFloat(part);
    if (!part.endsWith('%')) return number;
    return call[1] === 'oklch' ? (i === 0 ? number / 100 : (number * 0.4) / 100) : number * 2.55;
  });
  if (numbers.some(Number.isNaN)) return null;
  return call[1] === 'oklch' ? fromOklch(numbers[0], numbers[1], numbers[2]) : (numbers.map(channel) as Rgb);
}

function luminance([r, g, b]: Rgb): number {
  const linear = (value: number) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function contrast(a: Rgb, b: Rgb): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

export function shownColor(
  own: string | undefined,
  fill: string | undefined,
  theme: { background: string; foreground: string },
): string {
  const behind = parseColor(fill ?? theme.background);
  if (!behind) return own ?? theme.foreground;
  // On a fill the theme's text colour may be the fill's own, so black or white it is.
  const normal = !fill
    ? theme.foreground
    : contrast(behind, [0, 0, 0]) >= contrast(behind, [255, 255, 255])
      ? '#000000'
      : '#FFFFFF';
  const chosen = own ? parseColor(own) : null;
  return own && chosen && contrast(chosen, behind) >= READABLE ? own : normal;
}
