import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { isSecureContextError, requireSubtle, SECURE_CONTEXT_MESSAGE, SecureContextError } from '../subtleCrypto';

const SRC = join(import.meta.dir, '..', '..');
const ALLOWED = 'lib/subtleCrypto.ts';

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

describe('requireSubtle', () => {
  it('returns crypto.subtle on a secure context', () => {
    expect(requireSubtle()).toBe(globalThis.crypto.subtle);
  });

  it('throws SecureContextError with the HTTPS message when crypto.subtle is undefined', () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: original.getRandomValues.bind(original) },
      configurable: true,
    });
    try {
      let caught: unknown;
      try {
        requireSubtle();
      } catch (err) {
        caught = err;
      }
      expect(isSecureContextError(caught)).toBe(true);
      expect((caught as Error).message).toBe(SECURE_CONTEXT_MESSAGE);
      expect((caught as Error).message).toContain('HTTPS');
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });

  it('no file other than lib/subtleCrypto.ts reads crypto.subtle directly', () => {
    const offenders = sources(SRC)
      .map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }))
      .filter((f) => f.path !== ALLOWED && f.text.includes('crypto.subtle'))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });
});
