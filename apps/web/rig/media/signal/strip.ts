/**
 * The strip of black and white cells at the top of every test picture. Two rows of 20:
 * white reference, black reference, 24 bits of time, 5 bits of person, 8 bits of check sum, one
 * spare black cell. A value of 1 is white, and numbers are written most significant bit first.
 */
import type { PersonNo } from '../types';

export const STAMP_PERIOD = 2 ** 24;
const COLUMNS = 20;
const ROWS = 2;
const CELLS = COLUMNS * ROWS;
const STAMP_BITS = 24;
const PERSON_BITS = 5;
const CRC_BITS = 8;
const FIRST_DATA = 2;
const FIRST_CRC = FIRST_DATA + STAMP_BITS + PERSON_BITS;
/** Below this difference of the two reference cells a picture is not read. */
const MIN_CONTRAST = 64;
/** A row is 16 pixels high in a picture 180 pixels high. */
const ROW_SHARE = 16 / 180;

export interface StripRect {
  x: number;
  y: number;
  width: number;
  height: number;
  color: '#ffffff' | '#000000';
}

export interface StripReading {
  /** Milliseconds modulo 2^24. */
  stamp: number;
  person: PersonNo;
}

/** CRC-8 (polynomial 0x07, start 0xff, so that an all black payload does not check out). */
function crc8(bits: ArrayLike<number>, from: number, to: number): number {
  let crc = 0xff;
  for (let i = from; i < to; i++) {
    const feed = ((crc >> 7) ^ bits[i]!) & 1;
    crc = (crc << 1) & 0xff;
    if (feed) crc ^= 0x07;
  }
  return crc;
}

function writeBits(cells: Uint8Array, at: number, value: number, count: number): void {
  for (let i = 0; i < count; i++) cells[at + i] = (value >>> (count - 1 - i)) & 1;
}

function readBits(cells: ArrayLike<number>, at: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) value = value * 2 + cells[at + i]!;
  return value;
}

/** `stamp` may be a full `Date.now()`; only its low 24 bits are drawn. */
export function encodeStrip(stamp: number, person: PersonNo): Uint8Array {
  if (!Number.isInteger(person) || person < 0 || person >= 2 ** PERSON_BITS) {
    throw new RangeError(`person number out of range: ${person}`);
  }
  const cells = new Uint8Array(CELLS);
  cells[0] = 1;
  writeBits(cells, FIRST_DATA, Math.floor(stamp) % STAMP_PERIOD, STAMP_BITS);
  writeBits(cells, FIRST_DATA + STAMP_BITS, person, PERSON_BITS);
  writeBits(cells, FIRST_CRC, crc8(cells, FIRST_DATA, FIRST_CRC), CRC_BITS);
  return cells;
}

/** Rectangles that cover the full width at the top of a canvas of the given size, without gaps. */
export function stripRects(cells: ArrayLike<number>, width: number, height: number): StripRect[] {
  const rowHeight = height * ROW_SHARE;
  const rects: StripRect[] = [];
  for (let i = 0; i < CELLS; i++) {
    const column = i % COLUMNS;
    const row = Math.floor(i / COLUMNS);
    const x = Math.round((column * width) / COLUMNS);
    const y = Math.round(row * rowHeight);
    rects.push({
      x,
      y,
      width: Math.round(((column + 1) * width) / COLUMNS) - x,
      height: Math.round((row + 1) * rowHeight) - y,
      color: cells[i] ? '#ffffff' : '#000000',
    });
  }
  return rects;
}

/** Mean of the middle half of a cell, so that blur at its edges and single noisy pixels do not count. */
function sampleCell(
  luma: ArrayLike<number>,
  stride: number,
  width: number,
  height: number,
  index: number,
): number {
  const cellWidth = width / COLUMNS;
  const rowHeight = height * ROW_SHARE;
  const left = Math.floor(((index % COLUMNS) + 0.25) * cellWidth);
  const top = Math.floor((Math.floor(index / COLUMNS) + 0.25) * rowHeight);
  const right = Math.max(left + 1, Math.floor(((index % COLUMNS) + 0.75) * cellWidth));
  const bottom = Math.max(top + 1, Math.floor((Math.floor(index / COLUMNS) + 0.75) * rowHeight));
  let sum = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) sum += luma[y * stride + x]!;
  }
  return sum / ((right - left) * (bottom - top));
}

/** Reads a luma plane (or any one channel). Null when the picture can not be trusted. */
export function readStrip(
  luma: ArrayLike<number>,
  stride: number,
  width: number,
  height: number,
): StripReading | null {
  if (width < COLUMNS || height * ROW_SHARE * ROWS < ROWS) return null;
  const white = sampleCell(luma, stride, width, height, 0);
  const black = sampleCell(luma, stride, width, height, 1);
  // Written so that NaN from a buffer that is too short also ends here.
  if (!(white - black >= MIN_CONTRAST)) return null;
  const threshold = (white + black) / 2;
  const cells = new Uint8Array(CELLS);
  for (let i = FIRST_DATA; i < CELLS; i++) {
    cells[i] = sampleCell(luma, stride, width, height, i) > threshold ? 1 : 0;
  }
  if (readBits(cells, FIRST_CRC, CRC_BITS) !== crc8(cells, FIRST_DATA, FIRST_CRC)) return null;
  return {
    stamp: readBits(cells, FIRST_DATA, STAMP_BITS),
    person: readBits(cells, FIRST_DATA + STAMP_BITS, PERSON_BITS),
  };
}

/** The full time closest to `near` whose low 24 bits are `stamp`. */
export function unwrapStamp(stamp: number, near: number): number {
  const base = Math.floor(near / STAMP_PERIOD) * STAMP_PERIOD + stamp;
  if (base - near > STAMP_PERIOD / 2) return base - STAMP_PERIOD;
  if (near - base > STAMP_PERIOD / 2) return base + STAMP_PERIOD;
  return base;
}
