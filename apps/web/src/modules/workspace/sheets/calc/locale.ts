export type Locale = 'en-US' | 'en-GB' | 'id-ID';

/** A locale the app does not support reads as en-US. */
export function readLocale(locale: string | undefined): Locale {
  return locale === 'en-GB' || locale === 'id-ID' ? locale : 'en-US';
}

export function decimalSign(locale: Locale): '.' | ',' {
  return locale === 'id-ID' ? ',' : '.';
}

export function groupSign(locale: Locale): '.' | ',' {
  return locale === 'id-ID' ? '.' : ',';
}

export function dayFirst(locale: Locale): boolean {
  return locale !== 'en-US';
}
