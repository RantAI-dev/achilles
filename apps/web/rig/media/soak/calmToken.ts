/** The token with which a person of the calm room joins. */
import type { ServerKeys } from '../stack/recipe.ts';
import { joinToken } from '../stack/token.ts';
import type { SoakConfig } from './types.ts';

/** What a folder without the setting had, and a long run has. */
export const HOUR_TOKEN_SECONDS = 3600;
/** Short enough for a rehearsal to lose the signalling after the first token is over. */
export const REHEARSAL_TOKEN_SECONDS = 600;

export const calmToken = (keys: ServerKeys, who: string, config: SoakConfig, now = Date.now()): string =>
  joinToken(keys, who, { room: 'calm' }, now, undefined, config.calmTokenSeconds);
