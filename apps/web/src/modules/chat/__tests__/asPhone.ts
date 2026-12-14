import { PHONE_QUERY } from '../../../lib/phone';

/** Puts the page at a phone's width; the returned function puts it back. */
export function asPhone(): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
  return () => {
    window.matchMedia = original;
  };
}
