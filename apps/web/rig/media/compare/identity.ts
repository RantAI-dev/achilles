/** What exactly was run as a server, so that a table can be traced back to it. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ServerRecipe } from '../types.ts';

export interface Identity {
  name: string;
  image: string;
  /** Absent when the image is not on the machine yet. */
  imageId?: string;
  binarySha256?: string;
  /** Of the recipe as read, with its config template and without the keys of a run. */
  recipeSha256: string;
}

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

function localImageId(image: string): string | undefined {
  try {
    const args = ['image', 'inspect', '--format', '{{.Id}}', image];
    return execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return undefined;
  }
}

export function identityOf(recipe: ServerRecipe, imageId: (image: string) => string | undefined = localImageId): Identity {
  return {
    name: recipe.name,
    image: recipe.image,
    imageId: imageId(recipe.image),
    binarySha256: recipe.binary ? sha256(readFileSync(recipe.binary)) : undefined,
    recipeSha256: sha256(JSON.stringify(recipe)),
  };
}
