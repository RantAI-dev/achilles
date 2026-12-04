import { describe, expect, it } from 'bun:test';
import { hasDuplicateTopLevelKey } from '../jsonKeys';

describe('hasDuplicateTopLevelKey', () => {
  it('finds a repeated top-level key, compared after unescaping', () => {
    expect(hasDuplicateTopLevelKey('{"name":"a","name":"b"}')).toBe(true);
    expect(hasDuplicateTopLevelKey('{"name":"a","n\\u0061me":"b"}')).toBe(true);
    expect(hasDuplicateTopLevelKey('{ "a" : 1 , "b" : 2 , "a" : 3 }')).toBe(true);
  });

  it('ignores keys inside nested objects and arrays and strings that look like keys', () => {
    expect(hasDuplicateTopLevelKey('{"a":{"x":1,"x":2},"b":[{"y":1},{"y":2}]}')).toBe(false);
    expect(hasDuplicateTopLevelKey('{"a":"a","b":"\\"a\\""}')).toBe(false);
    expect(hasDuplicateTopLevelKey('{"a":{"b":1},"b":2}')).toBe(false);
    expect(hasDuplicateTopLevelKey('[{"a":1,"a":2}]')).toBe(false);
  });
});
