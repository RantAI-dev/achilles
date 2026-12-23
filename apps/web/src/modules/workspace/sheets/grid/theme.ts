/** The colours the canvas draws with, read from the theme's CSS variables. */
import { toneClass, type CalendarTone } from '../../../../lib/calendarTone';

export interface GridTheme {
  background: string;
  foreground: string;
  gridLine: string;
  headerBackground: string;
  headerText: string;
  headerMarked: string;
  accent: string;
  frozenLine: string;
  font: string;
  peers: string[];
}

/** A peer's `tone` indexes this list. */
export const PEER_TONES: CalendarTone[] = ['blue', 'orange', 'purple', 'yellow', 'red', 'green'];

export function readTheme(element: HTMLElement): GridTheme {
  const style = getComputedStyle(element);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const foreground = read('--foreground', '#111111');
  // A tone's colours are variables of its class, so an element has to wear the class to give them.
  const peers = PEER_TONES.map((tone) => {
    const probe = element.ownerDocument.createElement('span');
    probe.className = toneClass(tone);
    probe.hidden = true;
    element.appendChild(probe);
    const bar = getComputedStyle(probe).getPropertyValue('--ce-bar').trim();
    probe.remove();
    return bar || foreground;
  });
  return {
    background: read('--background', '#ffffff'),
    foreground,
    gridLine: read('--border', '#eaeaea'),
    headerBackground: read('--canvas', '#f3f3f2'),
    headerText: read('--muted-foreground', '#6b6b6b'),
    headerMarked: read('--rail-on', '#e6e6e5'),
    accent: read('--primary', foreground),
    frozenLine: read('--fg-3', '#8a8a8a'),
    font: read('--font-sans', 'sans-serif'),
    peers,
  };
}
