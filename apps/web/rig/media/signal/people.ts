import type { PersonNo, Source } from '../types';

/** People have the numbers 0 to 15. Their shared screen counts as somebody else, 16 further on. */
export const SCREEN_OFFSET = 16;

const isScreen = (source: Source): boolean => source === 'screen_share' || source === 'screen_share_audio';

/** The number in the strip or the melody of one track. */
export function numberOf(person: PersonNo, source: Source): PersonNo {
  if (!Number.isInteger(person) || person < 0 || person >= SCREEN_OFFSET) {
    throw new RangeError(`person number out of range: ${person}`);
  }
  return isScreen(source) ? person + SCREEN_OFFSET : person;
}

/** The person a number belongs to, whichever track it came from. */
export const personBehind = (number: PersonNo): PersonNo => number % SCREEN_OFFSET;

export const isPicture = (source: Source): boolean => source === 'camera' || source === 'screen_share';
