import { describe, expect, test } from 'bun:test';
import { uploadLimitsFromMe, uploadRefusal } from '../uploadLimits';

describe('uploadLimitsFromMe', () => {
  test('reads the limit and storage flag the server sends', () => {
    expect(uploadLimitsFromMe({ maxUploadBytes: 1048576, isStorageConfigured: true })).toEqual({
      maxBytes: 1048576,
      storageConfigured: true,
    });
  });

  test('storage off arrives as a null limit with the flag false', () => {
    expect(uploadLimitsFromMe({ maxUploadBytes: null, isStorageConfigured: false })).toEqual({
      maxBytes: null,
      storageConfigured: false,
    });
  });

  test('an older server without the fields behaves as today: storage on, no known limit', () => {
    const older = {} as { maxUploadBytes: number | null; isStorageConfigured: boolean };
    expect(uploadLimitsFromMe(older)).toEqual({ maxBytes: null, storageConfigured: true });
    expect(uploadLimitsFromMe(null)).toEqual({ maxBytes: null, storageConfigured: true });
    expect(uploadLimitsFromMe(undefined)).toEqual({ maxBytes: null, storageConfigured: true });
  });
});

describe('uploadRefusal', () => {
  const on = { maxBytes: 1024, storageConfigured: true };

  test('a file over the limit is refused with a message naming the file and the limit', () => {
    const refusal = uploadRefusal({ name: 'big.zip', size: 2048 }, on);
    expect(refusal).toContain('big.zip');
    expect(refusal).toContain('1 KB');
  });

  test('a file at or under the limit is accepted', () => {
    expect(uploadRefusal({ name: 'at.bin', size: 1024 }, on)).toBeNull();
    expect(uploadRefusal({ name: 'small.bin', size: 5 }, on)).toBeNull();
  });

  test('no known limit accepts any size, as an older server does today', () => {
    expect(uploadRefusal({ name: 'huge.bin', size: 10_000_000 }, { maxBytes: null, storageConfigured: true })).toBeNull();
  });

  test('storage off refuses every file with the reason, whatever its size', () => {
    const refusal = uploadRefusal({ name: 'small.bin', size: 5 }, { maxBytes: null, storageConfigured: false });
    expect(refusal).toContain('storage is not configured');
  });
});
