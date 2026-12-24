import * as cast from './cast.ts';
import * as checks from './checks.ts';
import { NotTested, type Case } from './types.ts';

/** What a file of cases outside this folder gets, so that it does not have to know where the rig lies. */
export const KIT = { ...cast, ...checks, NotTested };

/** The default export of such a file. */
export type Elsewhere = (kit: typeof KIT) => readonly Case[];
