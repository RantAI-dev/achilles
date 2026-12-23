// A page of a deck after inheritance: every value is final and nothing is left to look up.
// Lengths are EMU, angles 1/60000 of a degree, font sizes 1/100 of a point, shares 0 to 100,000.

export type Frame = readonly [x: number, y: number, w: number, h: number];
export interface Color { hex: string; alpha: number }                                   // '#rrggbb', lower case
/** `page` is always a live slide: the model turns a link to anything else into `null`. */
export type Link = { href: string } | { page: string };
export interface Picture { id: string; src: string; width: number; height: number }     // `src` as stored, pixels

export type Fill =
  | { type: 'none' }
  | { type: 'solid'; color: Color }
  | { type: 'gradient'; angle: number; stops: readonly (readonly [place: number, color: Color])[] }
  | { type: 'image'; image: Picture | null; mode: 'stretch' | 'cover' | 'tile'; alpha: number };

export type Stroke =
  | { type: 'none' }
  | { type: 'solid'; color: Color; width: number; dash: 'solid' | 'dash' | 'dot' | 'dashDot' | 'longDash' };

export interface RunStyle {
  size: number; font: string; color: Color;
  bold: boolean; italic: boolean; underline: boolean; strike: boolean;
}
export interface ParagraphStyle {
  align: 'left' | 'center' | 'right' | 'justify';
  level: number; indent: number; hanging: number;
  lineSpacing: number; spaceBefore: number; spaceAfter: number;
}
export type Run =
  | { type: 'text'; text: string; style: RunStyle; link: Link | null }
  | { type: 'break' }
  | { type: 'slideNumber'; style: RunStyle; link: Link | null };
export interface Paragraph {
  style: ParagraphStyle;
  sign: string | null;          // the bullet or the finished number, '3.' for example
  base: RunStyle;               // the style without marks: of the sign, and of an empty paragraph
  runs: readonly Run[];
}

export type VAlign = 'top' | 'middle' | 'bottom';
export type Inset = readonly [left: number, top: number, right: number, bottom: number];     // EMU
export type Crop = readonly [left: number, top: number, right: number, bottom: number];      // shares, may be negative
export interface TextBox {
  paragraphs: readonly Paragraph[];     // at least one
  empty: boolean;                       // one paragraph at most and nothing in it (R7)
  inset: Inset; vAlign: VAlign;
  fit: 'none' | 'grow' | readonly [fontScale: number, spaceCut: number];
}

export type PlaceholderRole = 'title' | 'centerTitle' | 'subtitle' | 'body' | 'object' | 'picture' | 'date' | 'footer' | 'number';
export type LineEnd = 'none' | 'triangle' | 'stealth' | 'diamond' | 'oval' | 'arrow';

interface Box {
  id: string;
  from: 'slide' | 'layout' | 'master';  // only those of the slide itself can be selected on it
  frame: Frame; rot: number; flipH: boolean; flipV: boolean;
  group: string | null;                 // null when no other live element has the same
  placeholder: PlaceholderRole | null;
  name: string | null; alt: string | null;
}
export interface ShapeBox extends Box {
  kind: 'text' | 'shape';
  geom: string; adjust: readonly number[] | null;      // `rect` for text
  fill: Fill; stroke: Stroke; link: Link | null; text: TextBox;
}
export interface LineBox extends Box {
  kind: 'line';
  geom: string; adjust: readonly number[] | null; stroke: Stroke; ends: readonly [LineEnd, LineEnd];
}
export interface ImageBox extends Box {
  kind: 'image';
  image: Picture | null; geom: string; adjust: readonly number[] | null;
  crop: Crop; alpha: number; stroke: Stroke; link: Link | null;
}
export interface TableCell {
  row: number; col: number; rowSpan: number; colSpan: number;                 // 0-based places among live lines
  fill: Fill; vAlign: VAlign; inset: Inset;
  borders: { top: Stroke; right: Stroke; bottom: Stroke; left: Stroke };
  bodies: readonly { key: string | null; paragraphs: readonly Paragraph[] }[]; // `null`: no cell is stored yet
}
export interface TableBox extends Box {
  kind: 'table';
  fill: Fill; headerRow: boolean;
  rows: readonly { id: string; size: number }[]; cols: readonly { id: string; size: number }[];
  cells: readonly TableCell[];                                                // covered ones are left out
}
export type SlideElement = ShapeBox | LineBox | ImageBox | TableBox;

export interface Page {
  id: string; type: 'slide' | 'layout' | 'master'; name: string | null;
  size: readonly [w: number, h: number];
  number: number | null;                // of a slide, from 1, hidden ones counted
  background: Fill;
  elements: readonly SlideElement[];         // in drawing order
  hidden: boolean;
  transition: { type: 'none' | 'fade' | 'push' | 'wipe'; ms: number };
}
