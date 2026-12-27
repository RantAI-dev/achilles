/** The number formats on offer, each with how it looks in the document's locale. */
import { dayFirst, decimalSign, groupSign, readLocale } from '../../calc/locale';
import { GENERAL, isGeneral, toolbarFormats, type FormatKind } from '../../calc/numberFormats';

export const KIND_NAMES: Record<FormatKind, string> = {
  general: 'General',
  number: 'Number',
  percent: 'Percent',
  currency: 'Currency',
  date: 'Date',
  time: 'Time',
  datetime: 'Date and time',
  text: 'Text',
};

type Code = keyof ReturnType<typeof toolbarFormats>;

export interface NumberChoice {
  id: Code;
  label: string;
  /** The code to store; null for General, which is no format. */
  code: string | null;
  example: string;
}

export function numberChoices(locale: string | undefined, today: { year: number; month: number; day: number }) {
  const read = readLocale(locale);
  const codes = toolbarFormats(locale);
  const point = decimalSign(read);
  const whole = `1${groupSign(read)}234`;
  const money = `${whole}${point}56`;
  const two = (part: number) => String(part).padStart(2, '0');
  const date = dayFirst(read) ? `${two(today.day)}/${two(today.month)}/${today.year}` : `${today.month}/${today.day}/${today.year}`;
  const choice = (id: Code, label: string, example: string): NumberChoice => ({ id, label, code: id === 'general' ? null : codes[id], example });
  return {
    plain: [choice('general', 'General', `1234${point}56`), choice('number', 'Number', money), choice('percent', 'Percent', `12${point}34%`)],
    currency: [
      choice('usd', 'US dollar', `$${money}`),
      choice('eur', 'Euro', `€${money}`),
      choice('gbp', 'Pound', `£${money}`),
      choice('jpy', 'Yen', `¥${whole.slice(0, -1)}5`),
      choice('idr', 'Rupiah', `Rp${whole.slice(0, -1)}5`),
    ],
    rest: [
      choice('date', 'Date', date),
      choice('time', 'Time', '15:30:00'),
      choice('datetime', 'Date and time', `${date} 15:30:00`),
      choice('text', 'Text', `1234${point}56`),
    ],
  };
}

/** What Ctrl+Shift+4 sets: the money of the document's locale. */
export function localCurrency(locale: string | undefined): string {
  const read = readLocale(locale);
  const codes = toolbarFormats(locale);
  return read === 'id-ID' ? codes.idr : read === 'en-GB' ? codes.gbp : codes.usd;
}

/** The format a step of decimals starts from: the cell's own, else what its value shows. */
export function decimalStart(numFmt: string | undefined, shown: { text: string; kind: string } | null): string {
  if (!isGeneral(numFmt)) return numFmt as string;
  if (shown?.kind !== 'number') return GENERAL;
  const [mantissa, exponent] = shown.text.split(/E/i);
  // General groups no digits, so a point or a comma is the decimal sign.
  const [, decimals] = mantissa.split(/[.,]/);
  const code = decimals ? `0.${'0'.repeat(decimals.length)}` : '0';
  return exponent === undefined ? code : `${code}E+00`;
}
