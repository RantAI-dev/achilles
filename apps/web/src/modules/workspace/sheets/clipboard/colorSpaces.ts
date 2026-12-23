/** CSS Color 4 conversions to gamma encoded sRGB, channels 0 to 1 before clipping. */
export type Rgb = [number, number, number];
type Matrix = [Rgb, Rgb, Rgb];

const times = (m: Matrix, [a, b, c]: Rgb): Rgb => [
  m[0][0] * a + m[0][1] * b + m[0][2] * c,
  m[1][0] * a + m[1][1] * b + m[1][2] * c,
  m[2][0] * a + m[2][1] * b + m[2][2] * c,
];

const XYZ_TO_LINEAR: Matrix = [
  [3.2409699419, -1.5373831776, -0.4986107603],
  [-0.9692436363, 1.8759675015, 0.0415550574],
  [0.0556300797, -0.2039769589, 1.0569715142],
];
const D50_TO_D65: Matrix = [
  [0.9554734527, -0.0230985368, 0.0632593086],
  [-0.028369707, 1.009995458, 0.0210414003],
  [0.0123140016, -0.0205076964, 1.3303659366],
];
const P3_TO_XYZ: Matrix = [
  [0.4865709486, 0.2656676932, 0.1982172852],
  [0.2289745641, 0.6917385218, 0.0792869141],
  [0, 0.0451133819, 1.0439443689],
];

const encode = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

export const fromLinear = ([r, g, b]: Rgb): Rgb => [encode(r), encode(g), encode(b)];

export const fromP3 = ([r, g, b]: Rgb): Rgb =>
  fromLinear(times(XYZ_TO_LINEAR, times(P3_TO_XYZ, [decode(r), decode(g), decode(b)])));

export function fromOklab(L: number, a: number, b: number): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return fromLinear([
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]);
}

export function fromLab(L: number, a: number, b: number): Rgb {
  const epsilon = 216 / 24389;
  const kappa = 24389 / 27;
  const fy = (L + 16) / 116;
  const inverse = (f: number) => (f ** 3 > epsilon ? f ** 3 : (116 * f - 16) / kappa);
  const d50: Rgb = [
    inverse(fy + a / 500) * 0.9642956764,
    L > kappa * epsilon ? fy ** 3 : L / kappa,
    inverse(fy - b / 200) * 0.8251046025,
  ];
  return fromLinear(times(XYZ_TO_LINEAR, times(D50_TO_D65, d50)));
}

export function fromHsl(hue: number, saturation: number, lightness: number): Rgb {
  const amount = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + (((hue % 360) + 360) % 360) / 30) % 12;
    return lightness - amount * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

export function fromHwb(hue: number, white: number, black: number): Rgb {
  if (white + black >= 1) {
    const gray = white / (white + black);
    return [gray, gray, gray];
  }
  return fromHsl(hue, 1, 0.5).map((v) => v * (1 - white - black) + white) as Rgb;
}
