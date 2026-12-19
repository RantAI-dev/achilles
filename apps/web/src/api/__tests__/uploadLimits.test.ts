import { describe, expect, test } from 'bun:test';
import { STORAGE_OFF_MESSAGE, uploadLimitsFromMe, uploadRefusal } from '../uploadLimits';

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
    expect(uploadRefusal({ name: 'big.zip', size: 2048 }, on)).toBe(
      '"big.zip" is larger than the 1 KB limit for one file.'
    );
  });

  test('a file one byte over the limit is refused without claiming its own rounded size', () => {
    // Both sizes round to "1 KB"; the words must not say the file is 1 KB and over 1 KB.
    expect(uploadRefusal({ name: 'big.zip', size: 1025 }, on)).toBe(
      '"big.zip" is larger than the 1 KB limit for one file.'
    );
  });

  test('the limit in the message is never rounded up past the real one', () => {
    const limits = { maxBytes: 2047, storageConfigured: true };
    expect(uploadRefusal({ name: 'notes.txt', size: 2048 }, limits)).toBe(
      '"notes.txt" is larger than the 1.9 KB limit for one file.'
    );
  });

  test('a file at or under the limit is accepted', () => {
    expect(uploadRefusal({ name: 'at.bin', size: 1024 }, on)).toBeNull();
    expect(uploadRefusal({ name: 'small.bin', size: 5 }, on)).toBeNull();
  });

  test('no known limit accepts any size, as an older server does today', () => {
    expect(uploadRefusal({ name: 'huge.bin', size: 10_000_000 }, { maxBytes: null, storageConfigured: true })).toBeNull();
  });

  test('storage off refuses every file with the shared reason, whatever its size', () => {
    expect(uploadRefusal({ name: 'small.bin', size: 5 }, { maxBytes: null, storageConfigured: false })).toBe(
      STORAGE_OFF_MESSAGE
    );
    expect(STORAGE_OFF_MESSAGE).toBe(
      'Uploads are turned off here. Ask your administrator to set up file storage.'
    );
  });
});
