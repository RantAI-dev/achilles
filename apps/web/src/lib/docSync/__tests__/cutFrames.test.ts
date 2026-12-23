// A SYNC or an UPDATE without a byte of update was cut on the way.
import { describe, expect, test } from 'bun:test';
import { decodeServerFrame } from '../frames';
import * as wire from './support/wire';

const decode = (bytes: Uint8Array) => decodeServerFrame(bytes.slice().buffer as ArrayBuffer);

describe('a frame that ends before its update', () => {
  test.each([
    ['SYNC', Uint8Array.of(wire.TAG.sync, 1, wire.ROLE_BYTES.editor, 1, 0)],
    ['SYNC with an empty vector', Uint8Array.of(wire.TAG.sync, 1, wire.ROLE_BYTES.editor, 0)],
    ['UPDATE', Uint8Array.of(wire.TAG.update, 1)],
  ])('is no %s', (_name, bytes) => {
    expect(decode(bytes)).toBeNull();
  });
});
