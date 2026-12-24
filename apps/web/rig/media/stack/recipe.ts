import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { ServerRecipe } from '../types.ts';

type Kind = 'text' | 'texts' | 'map';
type Field = { kind: Kind; required: boolean };

const FIELDS: { [K in keyof Required<ServerRecipe>]: Field } = {
  name: { kind: 'text', required: true },
  image: { kind: 'text', required: true },
  binary: { kind: 'text', required: false },
  command: { kind: 'texts', required: true },
  config: { kind: 'text', required: true },
  env: { kind: 'map', required: false },
  seccomp: { kind: 'text', required: false },
  ulimits: { kind: 'texts', required: false },
  user: { kind: 'text', required: false },
  memory: { kind: 'text', required: true },
};

const isText = (value: unknown) => typeof value === 'string' && value !== '';
const IS: Record<Kind, (value: unknown) => boolean> = {
  text: isText,
  texts: (value) => Array.isArray(value) && value.every(isText),
  map: (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string'),
};
const CALLED: Record<Kind, string> = {
  text: 'a text that is not empty',
  texts: 'a list of texts',
  map: 'an object with texts as values',
};

/** Checks a recipe. A field it does not know is refused: a misspelt limit would otherwise be no limit. */
export function parseRecipe(value: unknown): ServerRecipe {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('a recipe is a JSON object');
  const given = value as Record<string, unknown>;
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(FIELDS, name)) throw new Error(`unknown field "${name}"`);
  }
  for (const [name, field] of Object.entries(FIELDS)) {
    if (given[name] === undefined) {
      if (field.required) throw new Error(`field "${name}" is missing`);
    } else if (!IS[field.kind](given[name])) {
      throw new Error(`field "${name}" must be ${CALLED[field.kind]}`);
    }
  }
  const recipe = given as unknown as ServerRecipe;
  if (!/^\d+[mg]$/.test(recipe.memory)) throw new Error('field "memory" must look like 512m or 1g');
  for (const hole of ['{key}', '{secret}']) {
    if (!recipe.config.includes(hole)) throw new Error(`field "config" must contain ${hole}, or nobody can join`);
  }
  return recipe;
}

/** Reads a recipe file. Paths in it are relative to the file, or start with `~/`. */
export function readRecipe(path: string): ServerRecipe {
  try {
    const recipe = parseRecipe(JSON.parse(readFileSync(path, 'utf8')));
    for (const name of ['binary', 'seccomp'] as const) {
      const given = recipe[name];
      if (given === undefined) continue;
      const full = given.startsWith('~/') ? resolve(homedir(), given.slice(2)) : resolve(dirname(path), given);
      if (!existsSync(full)) throw new Error(`field "${name}" names a file that does not exist: ${full}`);
      recipe[name] = full;
    }
    return recipe;
  } catch (error) {
    throw new Error(`recipe ${path}: ${(error as Error).message}`);
  }
}

/** The file of another recipe of the same server: `livekit.json` and `livekit.vp8-only.json`. */
export const variantPath = (path: string, variant: string): string => path.replace(/(\.json)?$/, `.${variant}.json`);

export interface ServerKeys {
  key: string;
  secret: string;
}

export function fillConfig(config: string, ip: string, keys: ServerKeys): string {
  return config.replaceAll('{ip}', ip).replaceAll('{key}', keys.key).replaceAll('{secret}', keys.secret);
}
