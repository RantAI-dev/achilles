/** The names of days and months that go round in a fill. */
import type { Locale } from '../calc/locale';

export type WordList = readonly string[];

const lists = (...names: string[]): WordList[] => names.map((list) => list.split(' '));

/** Long before short: "May" alone is the month written out. */
const ENGLISH = lists(
  'Sunday Monday Tuesday Wednesday Thursday Friday Saturday',
  'January February March April May June July August September October November December',
  'Sun Mon Tue Wed Thu Fri Sat',
  'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec',
);

const INDONESIAN = lists(
  'Minggu Senin Selasa Rabu Kamis Jumat Sabtu',
  'Januari Februari Maret April Mei Juni Juli Agustus September Oktober November Desember',
  'Min Sen Sel Rab Kam Jum Sab',
  'Jan Feb Mar Apr Mei Jun Jul Agu Sep Okt Nov Des',
);

/** The workbook's own language first, so that its "April" is followed by its own May. */
export const wordLists = (locale: Locale): WordList[] => (locale === 'id-ID' ? [...INDONESIAN, ...ENGLISH] : ENGLISH);

export const isWord = (list: WordList, text: string): boolean => list.some((word) => word.toLowerCase() === text.toLowerCase());
