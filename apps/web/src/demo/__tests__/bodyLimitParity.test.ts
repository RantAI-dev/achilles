import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_BODY_BYTES } from '../http';

const SERVER_FILE = join(
  import.meta.dir,
  '../../../../../crates/achilles-server/src/body_limit.rs'
);

function serverMaxBodyBytes(): number {
  const source = readFileSync(SERVER_FILE, 'utf8');
  const match = source.match(/MAX_BODY_BYTES\s*:\s*usize\s*=\s*([^;]+);/);
  expect(match).not.toBeNull();
  const expr = match![1].trim();
  const product = /^\d+(?:\s*\*\s*\d+)*$/.test(expr);
  expect(
    product,
    `unsupported MAX_BODY_BYTES expression in body_limit.rs: ${expr}`
  ).toBe(true);
  return expr.split('*').reduce((acc, part) => acc * Number(part.trim()), 1);
}

describe('body limit parity', () => {
  test('matches the server limit in body_limit.rs', () => {
    expect(serverMaxBodyBytes()).toBe(MAX_BODY_BYTES);
  });
});
