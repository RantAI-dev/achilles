import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillConfig, parseRecipe, readRecipe, variantPath } from '../recipe.ts';

const good = { name: 'one', image: 'server:1', command: ['--config', '{config}'], config: '{ip} {key}: {secret}', memory: '1g' };

describe('a recipe', () => {
  test('of LiveKit is accepted', () => {
    const recipe = readRecipe(join(import.meta.dir, '../../recipes/livekit.json'));
    expect(recipe.image).toBe('livekit/livekit-server:v1.14.1');
    expect(recipe.config).toContain('tcp_port: 7881');
  });

  test('with a field nobody knows is refused by its name', () => {
    expect(() => parseRecipe({ ...good, memroy: '2g' })).toThrow('unknown field "memroy"');
    expect(() => parseRecipe({ ...good, toString: 'x' })).toThrow('unknown field "toString"');
  });

  test('says which field is missing or has the wrong kind', () => {
    const { image: _, ...without } = good;
    expect(() => parseRecipe(without)).toThrow('field "image" is missing');
    expect(() => parseRecipe({ ...good, command: '--config' })).toThrow('field "command" must be a list of texts');
    expect(() => parseRecipe({ ...good, env: { A: 1 } })).toThrow('field "env" must be an object');
    expect(() => parseRecipe({ ...good, memory: 'lots' })).toThrow('field "memory"');
    expect(() => parseRecipe([good])).toThrow('JSON object');
  });

  test('without a place for the key is refused', () => {
    expect(() => parseRecipe({ ...good, config: '{key}' })).toThrow('must contain {secret}');
  });

  test('names files next to itself, and they have to be there', () => {
    const folder = mkdtempSync(join(tmpdir(), 'recipe-test-'));
    const file = join(folder, 'recipes/own.json');
    mkdirSync(join(folder, 'recipes'));
    writeFileSync(file, JSON.stringify({ ...good, binary: '../server' }));
    expect(() => readRecipe(file)).toThrow(`field "binary" names a file that does not exist: ${join(folder, 'server')}`);
    writeFileSync(join(folder, 'server'), '');
    expect(readRecipe(file).binary).toBe(join(folder, 'server'));
    rmSync(folder, { recursive: true });
  });

  test('gets address and keys filled in everywhere', () => {
    const keys = { key: 'k', secret: 's' };
    expect(fillConfig('{ip} {ip} {key}: {secret}', '10.0.0.1', keys)).toBe('10.0.0.1 10.0.0.1 k: s');
  });
});

test('another recipe of the same server lies next to it', () => {
  expect(variantPath('../x/livekit.json', 'vp8-only')).toBe('../x/livekit.vp8-only.json');
  const recipes = join(import.meta.dir, '../../recipes');
  const [all, some] = [join(recipes, 'livekit.json'), variantPath(join(recipes, 'livekit.json'), 'vp8-only')].map(readRecipe);
  expect(some!.config).toContain('mime: video/vp8');
  // Nothing but the codecs may differ, or the case tests another server.
  expect({ ...some, name: all!.name, config: some!.config.replace(/room:\n(  .*\n)+/, '') }).toEqual(all);
});
