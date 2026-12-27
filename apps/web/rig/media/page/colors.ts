const FIRST_HUE = 50;
const HUES = 190;

/**
 * Hues from yellow over green to blue. Magenta belongs to the marker case, and red is left out as
 * well, because where red meets blue the encoder blends them into it.
 */
export const hueOf = (count: number): number => FIRST_HUE + (count % HUES);

/** What the marker person sends: nothing else in a room has this colour. */
export const MARKER_COLOR = '#ff00ff';
