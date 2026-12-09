/**
 * The app's colour look. "soft" (warm neutrals) is the default; "classic" is the earlier flat-grey
 * Mono, kept so the two can be compared. `?look=classic` or `?look=soft` in the URL switches and is
 * remembered in this browser.
 */
export type Look = 'soft' | 'classic';

const KEY = 'achilles.look';

export function applyLook(): Look {
  let look: Look = 'soft';
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('look');
    if (fromUrl === 'soft' || fromUrl === 'classic') localStorage.setItem(KEY, fromUrl);
    const saved = localStorage.getItem(KEY);
    if (saved === 'classic') look = 'classic';
  } catch {
    // Storage can be blocked; the default look still applies.
  }
  document.documentElement.dataset.look = look;
  return look;
}
