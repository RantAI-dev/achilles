/** Dates as Excel serial numbers of the 1900 system. */
const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);
/** Excel counts 29 February 1900, which never was, so the serials before it are one lower. */
const FAKE_LEAP_DAY = 60;

export const MAX_DATE_SERIAL = 2_958_465; // 31 December 9999

export function dateToSerial(year: number, month: number, day: number): number | null {
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  if (year === 1900 && month === 2 && day === 29) return FAKE_LEAP_DAY;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  const serial = (Date.UTC(year, month - 1, day) - EPOCH) / DAY_MS;
  return serial <= FAKE_LEAP_DAY ? serial - 1 : serial;
}

/** `serial` is a whole number from 1 to `MAX_DATE_SERIAL`. */
export function serialToDate(serial: number): { year: number; month: number; day: number } {
  if (serial === FAKE_LEAP_DAY) return { year: 1900, month: 2, day: 29 };
  const date = new Date(EPOCH + (serial < FAKE_LEAP_DAY ? serial + 1 : serial) * DAY_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
