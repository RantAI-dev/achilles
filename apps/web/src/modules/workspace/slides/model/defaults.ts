// What a reader takes where the document says nothing: the last values of rules R5 and R12, and what
// stands in for a required value that cannot be read.
import type { Frame, Inset } from '../deck';
import type { ColorMap, ColorScheme, Fonts } from './keyValues';
import type { LevelStyle } from './styleValues';

export const SLIDE_SIZE: readonly [number, number] = [12_192_000, 6_858_000];

/** A placeholder no frame is found for: the middle half of the slide. */
export const middleFrame = ([w, h]: readonly [number, number]): Frame => [
  Math.floor(w / 4), Math.floor(h / 4), Math.floor(w / 2), Math.floor(h / 2),
];

/** The last values of a text property (R5), but for level, indent, hanging and the spaces, which are 0. */
export const TEXT: Required<Pick<LevelStyle, 'size' | 'font' | 'color' | 'align' | 'list' | 'numbering' | 'bullet' | 'lineSpacing'>> = {
  size: 1800,
  font: '+minor',
  color: { c: 'tx1' },
  align: 'left',
  list: 'none',
  numbering: '1.',
  bullet: '•',
  lineSpacing: 100_000,
};

export const NOTES_SIZE = 1200;

export const INSET: Inset = [91_440, 45_720, 91_440, 45_720];
export const TRANSITION_MS = 500;

/** A row or column whose size cannot be read. */
export const ROW_SIZE = 370_840;
export const COL_SIZE = 914_400;

/** The colour map without one (R6); every other name goes to itself. */
export const PLAIN_MAP: ColorMap = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };

/** A master whose theme cannot be read. */
export const FALLBACK_COLORS: ColorScheme = {
  dk1: '#000000', lt1: '#FFFFFF', dk2: '#1F2937', lt2: '#F3F4F6', accent1: '#2563EB', accent2: '#EA580C',
  accent3: '#16A34A', accent4: '#9333EA', accent5: '#0891B2', accent6: '#DB2777', hlink: '#1D4ED8', folHlink: '#6D28D9',
};
export const FALLBACK_FONTS: Fonts = { major: 'Arial', minor: 'Arial' };
