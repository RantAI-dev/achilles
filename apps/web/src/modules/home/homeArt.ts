/** The Home background scenes, drawn as an ordered 4×4 Bayer dither on a small canvas and scaled
 *  up. Every ink is pulled towards the page colour so the scene stays a quiet background. */

export type Scene = 'aegean' | 'hills' | 'santorini' | 'temple' | 'voyage' | 'olympus';
export const SCENES: { id: Scene; label: string }[] = [
  { id: 'aegean', label: 'Aegean' },
  { id: 'hills', label: 'Hills' },
  { id: 'santorini', label: 'Santorini' },
  { id: 'temple', label: 'Temple' },
  { id: 'voyage', label: 'Voyage' },
  { id: 'olympus', label: 'Olympus' },
];
type RGB = [number, number, number];

export interface SceneOptions {
  /** True in dark mode: the moon and stars instead of the sun. */
  night: boolean;
  /** The colour the scene fades into (the panel behind Home). */
  base: RGB;
  reducedMotion: boolean;
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
const mix = (a: RGB, b: RGB, f: number): RGB => a.map((v, i) => Math.round(v + (b[i] - v) * f)) as RGB;
const css = (c: RGB) => `rgb(${c.join(',')})`;

function palette(o: SceneOptions): RGB[] {
  const inks = o.night
    ? ['#121719', '#16222b', '#1c3140', '#244459', '#335f7e', '#a9c9e3']
    : ['#ffffff', '#eaf3fa', '#d6e8f5', '#bcd9ef', '#93c1e6', '#5a9fd6'];
  return inks.map((c, i) => (i === 0 ? o.base : mix(hex(c), o.base, o.night ? 0.35 : 0.42)));
}

function dither(ctx: CanvasRenderingContext2D, w: number, h: number, pal: RGB[], toneAt: (x: number, y: number) => number) {
  const n = pal.length - 1;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = Math.max(0, Math.min(1, toneAt(x, y)));
      const s = t * n;
      const i = Math.floor(s);
      const c = pal[Math.min(n, s - i > BAYER[(y & 3) * 4 + (x & 3)] ? i + 1 : i)];
      const o = (y * w + x) * 4;
      d[o] = c[0];
      d[o + 1] = c[1];
      d[o + 2] = c[2];
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function rand(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

// Built on first use: test environments have no Path2D.
let shapes: { ring: Path2D; face: Path2D } | null = null;
const mascotShapes = () =>
  (shapes ??= {
    ring: new Path2D('M34 21H66A29 29 0 0 1 66 79H34A29 29 0 0 1 34 21ZM34 31H66A19 19 0 0 1 66 69H34A19 19 0 0 1 34 31Z'),
    face: new Path2D('M34 26H66A24 24 0 0 1 66 74H34A24 24 0 0 1 34 26Z'),
  });

/** Achilles at scale s, centred on (x, y), dimmed like the rest of the scene. */
function mascot(ctx: CanvasRenderingContext2D, o: SceneOptions, x: number, y: number, s: number, blink: boolean, tilt: number) {
  const dim = (h: string) => css(mix(hex(h), o.base, o.night ? 0.3 : 0.35));
  const { ring, face } = mascotShapes();
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate((tilt * Math.PI) / 180);
  ctx.scale(s, s);
  ctx.translate(-50, -50);
  ctx.fillStyle = dim(o.night ? '#dce8f2' : '#ffffff');
  ctx.fill(face);
  ctx.fillStyle = dim('#5CB6F9');
  ctx.fill(ring, 'evenodd');
  ctx.fillStyle = dim('#050A30');
  for (const ex of [39, 61]) {
    ctx.beginPath();
    ctx.ellipse(ex, 50, 7, blink ? 1.4 : 7, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function sunDisk(ctx: CanvasRenderingContext2D, o: SceneOptions, x: number, y: number, r: number) {
  ctx.fillStyle = css(mix(hex('#fbe3a6'), o.base, 0.45));
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

/** Night sky: a crescent moon with a soft halo and twinkling stars. Returns null below the sky. */
function nightSky(dx: number, dy: number, r: number, star: number | undefined, t: number, y: number, h: number) {
  const dd = Math.hypot(dx, dy);
  if (dd < r) return Math.hypot(dx + r * 0.45, dy - r * 0.2) < r * 0.85 ? 0.1 : 0.95;
  if (star !== undefined) return 0.5 + 0.45 * Math.sin(t * 1.5 + star * 9);
  return 0.05 + 0.2 * (y / h) + (dd < r * 2.6 ? 0.14 * (1 - dd / (r * 2.6)) : 0);
}

function stars(w: number, h: number, sky: number, seed: number) {
  const r = rand(seed);
  const out = new Map<number, number>();
  for (let i = 0; i < Math.round((w * h) / 250); i++) out.set(Math.floor(r() * sky) * w + Math.floor(r() * w), r());
  return out;
}

/** The sky at (x, y): sun and halo by day, moon and stars by night. `bottom` is where the sky ends. */
function skyTone(o: SceneOptions, x: number, y: number, sun: [number, number, number], starAt: number | undefined, t: number, bottom: number) {
  const [sx, sy, r] = sun;
  const dx = x - sx;
  const dy = y - sy;
  if (o.night) return nightSky(dx, dy, r, starAt, t, y, bottom / 0.75);
  const dd = Math.hypot(dx, dy);
  if (dd < r * 1.15) return 0;
  const tone = 0.34 - 0.24 * (y / bottom);
  return dd < r * 2.4 ? tone * (0.45 + (0.55 * dd) / (r * 2.4)) : tone;
}

/** Gently moving water below the horizon `hz`, with the sun or moon's path on it at `sx`. */
function seaTone(o: SceneOptions, x: number, y: number, w: number, h: number, hz: number, sx: number, t: number) {
  const depth = (y - hz) / (h - hz);
  const wave = Math.sin((y - hz) * (0.5 + depth * 2.2) * 1.2 + Math.sin(x * 0.045 + t * 0.6) * 1.6 + t * 1.3);
  if (Math.abs(x - sx) < 2 + depth * w * 0.06 && wave > 0.25) return o.night ? 0.7 : 0.05;
  return (o.night ? 0.2 + depth * 0.06 : 0.42 + depth * 0.14) + wave * (o.night ? 0.04 : 0.06);
}

const sunAt = (o: SceneOptions, w: number, h: number): [number, number, number] => (o.night ? [w * 0.68, h * 0.32, 11] : [w * 0.6, h * 0.32, 11]);

/** A calm sea horizon; Achilles bobs on the water on the right. */
function aegean(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const hz = Math.round(h * 0.56);
  const sun = sunAt(o, w, h);
  const [sx, sy, r] = sun;
  const ix0 = w * 0.86;
  const ix1 = w * 1.04;
  const island = (x: number) => (x > ix0 && x < ix1 ? h * 0.07 * (1 - ((x - (ix0 + ix1) / 2) / ((ix1 - ix0) / 2)) ** 2) : 0);
  const sky = o.night ? stars(w, h, hz * 0.92, 7) : null;
  dither(ctx, w, h, palette(o), (x, y) => {
    if (y >= hz) return seaTone(o, x, y, w, h, hz, sx, t);
    if (y >= hz - island(x)) return o.night ? 0.32 : 0.62;
    return skyTone(o, x, y, sun, sky?.get(y * w + x), t, hz);
  });
  if (!o.night) sunDisk(ctx, o, sx, sy, r);
  const still = o.reducedMotion;
  const s = 0.22;
  const bx = w * 0.8;
  const by = hz + 4 + (still ? 0 : Math.sin(t * 1.4) * 0.8);
  ctx.fillStyle = css(palette(o)[o.night ? 1 : 2]);
  ctx.fillRect(bx - 34 * s, by + 32 * s, 68 * s, 1);
  mascot(ctx, o, bx, by, s, !still && t % 6 < 0.18, -10 + (still ? 0 : Math.sin(t * 1.4) * 4));
}

/** Rolling hills with cypress trees, clouds by day and stars by night; Achilles sits on the far ridge. */
function hills(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const TAU = Math.PI * 2;
  const [sx, sy, r] = o.night ? [w * 0.68, h * 0.32, 11] : [w * 0.6, h * 0.32, 11];
  const ridge = [
    (x: number) => h * (0.5 + 0.035 * Math.sin((x / w) * TAU * 1.1 + 0.6) + 0.015 * Math.sin((x / w) * TAU * 3.1 + 1)),
    (x: number) => h * (0.6 + 0.04 * Math.sin((x / w) * TAU * 0.9 + 2.2) + 0.015 * Math.sin((x / w) * TAU * 2.7)),
    (x: number) => h * (0.72 + 0.04 * Math.sin((x / w) * TAU * 0.7 + 4.1) + 0.012 * Math.sin((x / w) * TAU * 2.1 + 0.5)),
  ];
  const hx = w * 0.8;
  const trees = [0.06, 0.08, 0.36, 0.62, 0.64, 0.95]
    .map((f, i) => ({ x: w * f, b: ridge[1](w * f), th: h * (0.12 + (i % 3) * 0.02), tw: Math.max(1.2, w * 0.005) }))
    .filter((tr) => Math.abs(tr.x - hx) > w * 0.05);
  const drift = o.reducedMotion ? 0 : t * 1.2;
  const clouds = (
    [
      [0.12, 0.16, 1],
      [0.46, 0.1, 0.8],
      [0.78, 0.2, 1.1],
    ] as const
  ).map(([cx, cy, k], i) => ({ x: ((cx * (w + 60) + drift * (0.6 + i * 0.3)) % (w + 60)) - 30, y: h * cy, k: k * h * 0.07 }));
  const inCloud = (x: number, y: number) =>
    clouds.some(
      (c) =>
        Math.hypot((x - c.x) / 1.8, y - c.y) < c.k ||
        Math.hypot((x - c.x - c.k * 1.6) / 1.6, y - c.y - c.k * 0.3) < c.k * 0.8 ||
        Math.hypot((x - c.x + c.k * 1.5) / 1.5, y - c.y - c.k * 0.35) < c.k * 0.7
    );
  const sky = o.night ? stars(w, h, h * 0.5, 11) : null;
  dither(ctx, w, h, palette(o), (x, y) => {
    for (const tr of trees) {
      const dx = (x - tr.x) / tr.tw;
      const dy = (y - (tr.b - tr.th * 0.5)) / (tr.th * 0.5);
      if (dx * dx + dy * dy < 1 && y < tr.b + 1) return o.night ? 0.02 : 0.7;
    }
    if (y >= ridge[2](x)) return (o.night ? 0.1 : 0.6) + 0.04 * Math.sin(x * 0.7 + y * 1.3);
    if (y >= ridge[1](x)) return o.night ? 0.17 : 0.48;
    if (y >= ridge[0](x)) return o.night ? 0.24 : 0.36;
    const dx = x - sx;
    const dy = y - sy;
    if (o.night) return nightSky(dx, dy, r, sky?.get(y * w + x), t, y, h);
    if (inCloud(x, y)) return 0.02;
    const dd = Math.hypot(dx, dy);
    if (dd < r * 1.15) return 0;
    const tone = 0.3 - 0.2 * (y / (h * 0.5));
    return dd < r * 2.4 ? tone * (0.45 + (0.55 * dd) / (r * 2.4)) : tone;
  });
  if (!o.night) sunDisk(ctx, o, sx, sy, r);
  const still = o.reducedMotion;
  const s = 0.22;
  mascot(ctx, o, hx, ridge[0](hx) - 25 * s + (still ? 0 : Math.sin(t * 1.1) * 0.5), s, !still && t % 5.5 < 0.18, -6 + (still ? 0 : Math.sin(t * 0.7) * 3));
}

/** A cliff village of white houses with blue domes over the sea; Achilles floats below it. */
function santorini(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const hz = Math.round(h * 0.58);
  const sun = sunAt(o, w, h);
  const edge = w * 0.4;
  const cliff = (x: number) => h * (0.36 + 0.035 * Math.sin(x * 0.09)) + (x > edge * 0.7 ? ((x - edge * 0.7) / (edge * 0.3)) ** 2 * (hz - h * 0.36) : 0);
  const r = rand(5);
  const houses = Array.from({ length: 11 }, (_, i) => {
    const x = w * (0.015 + i * 0.026 + r() * 0.008);
    const hw = w * (0.012 + r() * 0.006);
    return { x, hw, top: cliff(x) - h * (0.05 + r() * 0.05), base: cliff(x) + 2, dome: r() > 0.55, lit: r() };
  });
  const sky = o.night ? stars(w, h, hz * 0.9, 13) : null;
  dither(ctx, w, h, palette(o), (x, y) => {
    for (const hs of houses) {
      if (Math.abs(x - hs.x) > hs.hw + 3 || y > hs.base) continue;
      if (hs.dome && Math.hypot((x - hs.x) / hs.hw, (y - hs.top) / (hs.hw * 0.9)) < 1 && y <= hs.top) return o.night ? 0.48 : 0.86;
      if (Math.abs(x - hs.x) <= hs.hw && y >= hs.top) {
        if (o.night) return (x + y * 3) % 5 === 0 && hs.lit > 0.3 ? 0.9 + 0.08 * Math.sin(t * 2 + hs.lit * 9) : 0.3;
        return x > hs.x + hs.hw * 0.4 ? 0.14 : 0;
      }
    }
    if (x < edge && y >= cliff(x)) return (o.night ? 0.14 : 0.56) + 0.05 * Math.sin(x * 0.6 + y * 1.7);
    if (y >= hz) return seaTone(o, x, y, w, h, hz, sun[0], t);
    return skyTone(o, x, y, sun, sky?.get(y * w + x), t, hz);
  });
  if (!o.night) sunDisk(ctx, o, sun[0], sun[1], sun[2]);
  const still = o.reducedMotion;
  const s = 0.2;
  const by = hz + 4 + (still ? 0 : Math.sin(t * 1.3) * 0.8);
  mascot(ctx, o, w * 0.82, by, s, !still && t % 6.5 < 0.18, -8 + (still ? 0 : Math.sin(t * 1.3) * 4));
}

/** A temple of white columns on a hill; Achilles sits on the next ridge. */
function temple(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const TAU = Math.PI * 2;
  const sun = sunAt(o, w, h);
  const far = (x: number) => h * (0.55 + 0.03 * Math.sin((x / w) * TAU * 1.3 + 1.2));
  const hill = (x: number) => h * (0.66 - 0.2 * Math.exp(-(((x - w * 0.24) / (w * 0.16)) ** 2)) + 0.02 * Math.sin((x / w) * TAU * 2.3));
  const tx = w * 0.24;
  const tw = w * 0.13;
  const base = hill(tx);
  const colH = h * 0.13;
  const cols = 6;
  const sky = o.night ? stars(w, h, h * 0.5, 17) : null;
  const marble = o.night ? 0.36 : 0;
  dither(ctx, w, h, palette(o), (x, y) => {
    const lx = x - (tx - tw / 2);
    if (lx >= -2 && lx <= tw + 2 && y < base + 1 && y > base - colH - h * 0.09) {
      const top = base - colH;
      if (y >= base - 3) return o.night ? 0.3 : 0.12; // steps
      if (y >= top) {
        const pitch = tw / (cols - 1);
        const k = ((lx % pitch) + pitch) % pitch;
        if (lx >= 0 && lx <= tw && (k < 2.2 || k > pitch - 0.2)) return k < 1 ? marble : o.night ? 0.28 : 0.1;
      } else if (y >= top - 3) {
        if (lx >= -1 && lx <= tw + 1) return marble; // architrave
      } else if (Math.abs(lx - tw / 2) < (tw / 2 + 2) * (1 - (top - 3 - y) / (h * 0.06))) return o.night ? 0.3 : 0.08; // pediment
    }
    if (y >= hill(x)) return (o.night ? 0.12 : 0.56) + 0.04 * Math.sin(x * 0.7 + y * 1.3);
    if (y >= far(x)) return o.night ? 0.2 : 0.4;
    return skyTone(o, x, y, sun, sky?.get(y * w + x), t, h * 0.55);
  });
  if (!o.night) sunDisk(ctx, o, sun[0], sun[1], sun[2]);
  const still = o.reducedMotion;
  const s = 0.2;
  const mx = w * 0.82;
  mascot(ctx, o, mx, far(mx) - 23 * s + (still ? 0 : Math.sin(t * 1.1) * 0.5), s, !still && t % 6 < 0.18, 4 + (still ? 0 : Math.sin(t * 0.7) * 3));
}

/** A small sailing boat on open water with Achilles aboard; gulls drift by in the day. */
function voyage(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const hz = Math.round(h * 0.54);
  const sun = sunAt(o, w, h);
  const still = o.reducedMotion;
  const bx = w * (0.76 + (still ? 0 : 0.04 * Math.sin(t * 0.08)));
  const bob = still ? 0 : Math.sin(t * 1.2) * 0.9;
  const deck = hz + 6 + bob;
  const hullW = w * 0.06;
  const mast = { x: bx - hullW * 0.1, top: deck - h * 0.3 };
  const birds = still || o.night ? [] : [0, 1, 2].map((i) => ({ x: ((t * (4 + i) + i * w * 0.31) % (w + 20)) - 10, y: h * (0.14 + i * 0.07) + Math.sin(t * 2 + i) }));
  const sky = o.night ? stars(w, h, hz * 0.9, 19) : null;
  dither(ctx, w, h, palette(o), (x, y) => {
    const lx = x - bx;
    // Hull: a shallow bowl under the deck.
    if (y >= deck && y <= deck + 4 && Math.abs(lx) <= hullW * (1 - (y - deck) * 0.12)) return o.night ? 0.06 : 0.9;
    // Mainsail and jib either side of the mast.
    if (y >= mast.top && y < deck) {
      const f = (y - mast.top) / (deck - mast.top);
      if (Math.abs(x - mast.x) < 0.8) return o.night ? 0.08 : 0.85;
      if (x > mast.x && x - mast.x < f * hullW * 0.95) return o.night ? 0.55 : x - mast.x > f * hullW * 0.7 ? 0.1 : 0;
      if (x < mast.x && mast.x - x < f * hullW * 0.6 && f > 0.25) return o.night ? 0.45 : 0.06;
    }
    for (const b of birds) {
      const dx = Math.abs(x - b.x);
      if (dx < 3 && Math.abs(y - (b.y - dx * 0.6)) < 0.7) return 0.75;
    }
    if (y >= hz) return seaTone(o, x, y, w, h, hz, sun[0], t);
    return skyTone(o, x, y, sun, sky?.get(y * w + x), t, hz);
  });
  if (!o.night) sunDisk(ctx, o, sun[0], sun[1], sun[2]);
  const s = 0.13;
  mascot(ctx, o, bx + hullW * 0.45, deck - 4, s, !still && t % 7 < 0.18, still ? 0 : Math.sin(t * 1.2) * 3);
}

/** A snowy peak above a sea of clouds; Achilles rests on a cloud. */
function olympus(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  const sun = sunAt(o, w, h);
  const still = o.reducedMotion;
  const drift = still ? 0 : t;
  const peak = (x: number) => h * 0.2 + Math.abs(x - w * 0.22) * 0.55 + 2 * Math.sin(x * 0.4);
  const bank = (x: number, k: number) => {
    const sx = x + drift * (1.2 + k);
    return h * (0.5 + k * 0.08) - h * 0.035 * (Math.abs(Math.sin(sx * 0.045 + k * 2)) + 0.6 * Math.abs(Math.sin(sx * 0.11 + k)));
  };
  const sky = o.night ? stars(w, h, h * 0.55, 23) : null;
  dither(ctx, w, h, palette(o), (x, y) => {
    for (const k of [2, 1, 0]) {
      if (y >= bank(x, k)) return o.night ? 0.42 - k * 0.08 : 0.02 + k * 0.1;
    }
    if (y >= peak(x)) {
      const snow = y < h * 0.27 + Math.sin(x * 0.7) * 1.2;
      return snow ? (o.night ? 0.62 : 0.02) : x < w * 0.22 ? (o.night ? 0.24 : 0.5) : o.night ? 0.16 : 0.62;
    }
    return skyTone(o, x, y, sun, sky?.get(y * w + x), t, h * 0.55);
  });
  if (!o.night) sunDisk(ctx, o, sun[0], sun[1], sun[2]);
  const s = 0.2;
  const mx = w * 0.8;
  mascot(ctx, o, mx, bank(mx, 0) - 20 * s + (still ? 0 : Math.sin(t * 0.9) * 1.2), s, !still && t % 6 < 0.18, still ? 0 : Math.sin(t * 0.6) * 4);
}

const DRAW: Record<Scene, typeof aegean> = { aegean, hills, santorini, temple, voyage, olympus };

export function drawScene(scene: Scene, ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: SceneOptions) {
  DRAW[scene](ctx, w, h, t, o);
}

/** The first solid background colour behind an element, so the scene fades into the real panel.
 *  Read through a 1×1 canvas because computed colours can come back as oklch(). */
export function backgroundBehind(el: Element | null): RGB {
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  for (let node = el; node && probe; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (!color || color === 'transparent') continue;
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = color;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
    if (a > 230) return [r, g, b];
  }
  return [255, 255, 255];
}
