import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { DemoStore } from '../../demo/store';
import { randomUuid, type RandomSource } from '../randomUuid';

const SRC = join(import.meta.dir, '..', '..');
const ALLOWED = 'lib/randomUuid.ts';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__' && name !== 'content') out.push(...sources(path));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fillFromSeed(seed: number) {
  let value = seed;
  return (array: Uint8Array) => {
    for (let i = 0; i < array.length; i++) {
      value = (value * 1103515245 + 12345) & 0x7fffffff;
      array[i] = value & 0xff;
    }
    return array;
  };
}

describe('randomUuid', () => {
  const files = sources(SRC).map((path) => ({
    path: relative(SRC, path),
    text: readFileSync(path, 'utf8'),
  }));

  it('no file other than lib/randomUuid.ts uses randomUUID', () => {
    const offenders = files
      .filter((f) => f.path !== ALLOWED && f.text.includes('randomUUID'))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('uses crypto.randomUUID when available', () => {
    const source: RandomSource = { randomUUID: () => '123e4567-e89b-42d3-a456-426614174000' };
    const first = randomUuid(source);
    const second = randomUuid(source);
    expect(first).toMatch(V4);
    expect(second).toMatch(V4);
    // Same injected value keeps both equal; differing is checked on the other tiers.
  });

  it('falls back to crypto.getRandomValues', () => {
    const fill = fillFromSeed(42);
    const source: RandomSource = { getRandomValues: (array: Uint8Array) => fill(array) };
    const first = randomUuid(source);
    const second = randomUuid(source);
    expect(first).toMatch(V4);
    expect(second).toMatch(V4);
  });

  it('falls back to Math.random when neither is available', () => {
    const source: RandomSource = {};
    const first = randomUuid(source);
    const second = randomUuid(source);
    expect(first).toMatch(V4);
    expect(second).toMatch(V4);
    expect(first).not.toBe(second);
  });

  it('two calls differ on each tier', () => {
    const fill = fillFromSeed(7);
    const sourcesToTry: RandomSource[] = [
      { randomUUID: () => crypto.randomUUID() },
      { getRandomValues: (array: Uint8Array) => fill(array) },
      {},
    ];
    for (const source of sourcesToTry) {
      expect(randomUuid(source)).not.toBe(randomUuid(source));
    }
  });
});

describe('DemoStore on an insecure context', () => {
  it('constructs with only getRandomValues available', () => {
    const original = globalThis.crypto;
    const getRandomValues = original.getRandomValues.bind(original);
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: (array: Uint8Array) => getRandomValues(array) },
      configurable: true,
    });
    try {
      expect(() => new DemoStore()).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });
});
