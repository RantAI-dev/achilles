// A phone width for the agenda tests, and no CSS animations: happy-dom never ends one, and a closing
// sheet waits for its own before it goes.
import { PHONE_QUERY } from '../../../lib/phone';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

export function startPhone(): void {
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
  document.head.append(noMotion);
}

export function endPhone(): void {
  window.matchMedia = originalMatchMedia;
  noMotion.remove();
}
