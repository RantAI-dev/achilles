import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOCS_BODY_MAX_BYTES, MAX_BODY_BYTES } from '../http';

const SERVER_FILE = join(
  import.meta.dir,
  '../../../../../crates/achilles-server/src/body_limit.rs'
);

function serverLimit(name: string): number {
  const source = readFileSync(SERVER_FILE, 'utf8');
  const match = source.match(new RegExp(`\\b${name}\\s*:\\s*usize\\s*=\\s*([^;]+);`));
  expect(match).not.toBeNull();
  const expr = match![1].trim();
  const product = /^\d+(?:\s*\*\s*\d+)*$/.test(expr);
  expect(
    product,
    `unsupported ${name} expression in body_limit.rs: ${expr}`
  ).toBe(true);
  return expr.split('*').reduce((acc, part) => acc * Number(part.trim()), 1);
}

describe('body limit parity', () => {
  test('matches the server limit in body_limit.rs', () => {
    expect(serverLimit('MAX_BODY_BYTES')).toBe(MAX_BODY_BYTES);
  });

  test('matches the docs routes limit in body_limit.rs', () => {
    expect(serverLimit('DOCS_BODY_MAX_BYTES')).toBe(DOCS_BODY_MAX_BYTES);
  });
});
