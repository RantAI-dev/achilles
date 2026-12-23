import type {
  Color,
  ImageBox,
  LineBox,
  Page,
  Paragraph,
  ParagraphStyle,
  RunStyle,
  ShapeBox,
  SlideElement,
  TextBox,
} from '../../deck';

/** EMU of a length in CSS pixels, so a test can name what it expects on screen. */
export const emu = (px: number) => px * 9525;

export const color = (hex: string, alpha = 100_000): Color => ({ hex, alpha });

export const runStyle = (over: Partial<RunStyle> = {}): RunStyle => ({
  size: 1800,
  font: 'Arial',
  color: color('#111111'),
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  ...over,
});

export const paragraphStyle = (over: Partial<ParagraphStyle> = {}): ParagraphStyle => ({
  align: 'left',
  level: 0,
  indent: 0,
  hanging: 0,
  lineSpacing: 100_000,
  spaceBefore: 0,
  spaceAfter: 0,
  ...over,
});

export const paragraph = (text: string, over: Partial<Paragraph> = {}): Paragraph => ({
  style: paragraphStyle(),
  sign: null,
  base: runStyle(),
  runs: text ? [{ type: 'text', text, style: runStyle(), link: null }] : [],
  ...over,
});

export const textBox = (text = '', over: Partial<TextBox> = {}): TextBox => ({
  paragraphs: [paragraph(text)],
  empty: text === '',
  inset: [0, 0, 0, 0],
  vAlign: 'top',
  fit: 'none',
  ...over,
});

const base = (id: string) => ({
  id,
  from: 'slide' as const,
  frame: [emu(10), emu(20), emu(200), emu(100)] as const,
  rot: 0,
  flipH: false,
  flipV: false,
  group: null,
  placeholder: null,
  name: null,
  alt: null,
});

export const shape = (id: string, over: Partial<ShapeBox> = {}): ShapeBox => ({
  ...base(id),
  kind: 'shape',
  geom: 'rect',
  adjust: null,
  fill: { type: 'solid', color: color('#336699') },
  stroke: { type: 'none' },
  link: null,
  text: textBox(),
  ...over,
});

export const line = (id: string, over: Partial<LineBox> = {}): LineBox => ({
  ...base(id),
  kind: 'line',
  geom: 'straight',
  adjust: null,
  stroke: { type: 'solid', color: color('#222222'), width: emu(2), dash: 'solid' },
  ends: ['none', 'none'],
  ...over,
});

export const image = (id: string, over: Partial<ImageBox> = {}): ImageBox => ({
  ...base(id),
  kind: 'image',
  image: { id: 'pic-1', src: 'blob:one', width: 400, height: 200 },
  geom: 'rect',
  adjust: null,
  crop: [0, 0, 0, 0],
  alpha: 100_000,
  stroke: { type: 'none' },
  link: null,
  ...over,
});

export const page = (elements: readonly SlideElement[], over: Partial<Page> = {}): Page => ({
  id: 'slide-3',
  type: 'slide',
  name: 'Agenda',
  size: [emu(960), emu(540)],
  number: 3,
  background: { type: 'solid', color: color('#ffffff') },
  elements,
  hidden: false,
  transition: { type: 'none', ms: 0 },
  ...over,
});
