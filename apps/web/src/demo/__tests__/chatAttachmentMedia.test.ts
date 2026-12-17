import { describe, expect, it } from 'bun:test';
import type { AttachmentResponse } from '../chatStore';
import type { FieldError } from '../http';
import {
  attachmentMediaSignature,
  parseAttachmentIds,
  parseAttachmentObjects,
  parseSendAttachments,
  resolveSendAttachments,
  type SendableBlob,
} from '../handlers/chatAttachmentMedia';

const BLOB = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const OTHER = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91';
const NIL = '00000000-0000-0000-0000-000000000000';
const ORG = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const CALLER = { orgId: ORG, userId: ME };

/** The `field code` of each error, in order. */
function pairs(errors: FieldError[]): string[] {
  return errors.map((e) => `${e.field} ${e.code}`);
}

function parseObjects(value: unknown): { list: ReturnType<typeof parseAttachmentObjects>; errors: string[] } {
  const errors: FieldError[] = [];
  const list = parseAttachmentObjects(value, errors);
  return { list, errors: pairs(errors) };
}

/** A one-item `attachments` list: a valid blob id plus one more key. */
function withKey(key: string, value: unknown): unknown[] {
  return [{ blobId: BLOB, [key]: value }];
}

/** Distinct, valid, non-nil ids: the n-th one is `00000000-0000-4000-8000-00000000000n`. */
function uuidFor(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function blob(overrides: Partial<SendableBlob> = {}): SendableBlob {
  return {
    id: BLOB,
    orgId: ORG,
    ownerUserId: ME,
    filename: 'voice.webm',
    contentType: 'audio/webm',
    sizeBytes: 1234,
    status: 'ready',
    ...overrides,
  };
}

describe('parseAttachmentObjects: the list', () => {
  it('refuses anything that is not a list, at /attachments', () => {
    for (const value of ['x', 5, true, {}]) {
      expect(parseObjects(value).errors).toEqual(['/attachments invalid']);
    }
  });

  it('accepts an empty list and a list of ten, and refuses eleven as too_many without checking an item', () => {
    expect(parseObjects([])).toEqual({ list: [], errors: [] });
    const ten = Array.from({ length: 10 }, (_, i) => ({ blobId: uuidFor(i + 1) }));
    expect(parseObjects(ten).errors).toEqual([]);
    const eleven = Array.from({ length: 11 }, () => ({ blobId: 'not-a-uuid' }));
    const refused = parseObjects(eleven);
    expect(refused.errors).toEqual(['/attachments too_many']);
    // The placeholders keep the send counting as having attachments.
    expect(refused.list).toHaveLength(11);
    expect(refused.list.every((item) => item.blobId === null)).toBe(true);
  });
});

describe('parseAttachmentObjects: each item', () => {
  it('refuses an item that is not an object, at /attachments/{i}', () => {
    for (const item of ['x', 5, null, [BLOB]]) {
      expect(parseObjects([item]).errors).toEqual(['/attachments/0 invalid']);
    }
  });

  it('refuses a key other than blobId, durationMs and waveform, and still checks the blob id', () => {
    expect(parseObjects([{ blobId: BLOB, foo: 1 }]).errors).toEqual(['/attachments/0 invalid']);
    expect(parseObjects([{ blobId: BLOB, foo: 1 }]).list[0].blobId).toBe(BLOB);
  });

  it('requires a blob id that is a string, a UUID and not nil, at /attachments/{i}/blobId', () => {
    for (const item of [{ durationMs: 5 }, { blobId: 12 }, { blobId: 'not-a-uuid' }, { blobId: NIL }]) {
      expect(parseObjects([item]).errors).toEqual(['/attachments/0/blobId invalid']);
    }
  });

  it('refuses a repeated blob id at the later item, as duplicate', () => {
    expect(parseObjects([{ blobId: BLOB }, { blobId: BLOB }]).errors).toEqual(['/attachments/1/blobId duplicate']);
    expect(parseObjects([{ blobId: BLOB }, { blobId: OTHER }]).errors).toEqual([]);
  });
});

describe('parseAttachmentObjects: durationMs', () => {
  it('accepts absent and null as no length, and 1 and 86400000 as the bounds', () => {
    expect(parseObjects([{ blobId: BLOB }]).list[0].durationMs).toBeNull();
    expect(parseObjects(withKey('durationMs', null)).list[0].durationMs).toBeNull();
    for (const value of [1, 86_400_000]) {
      const parsed = parseObjects(withKey('durationMs', value));
      expect(parsed.errors).toEqual([]);
      expect(parsed.list[0].durationMs).toBe(value);
    }
  });

  it('refuses 0, -1, 86400001, 1.5, a string and a boolean, at /attachments/{i}/durationMs', () => {
    for (const value of [0, -1, 86_400_001, 1.5, '5', true]) {
      expect(parseObjects(withKey('durationMs', value)).errors).toEqual(['/attachments/0/durationMs invalid']);
    }
  });
});

describe('parseAttachmentObjects: waveform', () => {
  it('accepts absent and null, and 1 bar, 2 bars and 256 bars at the bounds', () => {
    expect(parseObjects(withKey('waveform', null)).list[0].waveform).toBeNull();
    const full = Array.from({ length: 256 }, (_, i) => i);
    for (const bars of [[7], [0, 255], full]) {
      const parsed = parseObjects(withKey('waveform', bars));
      expect(parsed.errors).toEqual([]);
      expect(parsed.list[0].waveform).toEqual(bars);
    }
  });

  it('refuses a value that is not a list, an empty list, and 257 bars, at /attachments/{i}/waveform', () => {
    for (const value of [[], 5, 'x', {}]) {
      expect(parseObjects(withKey('waveform', value)).errors).toEqual(['/attachments/0/waveform invalid']);
    }
    const tooLong = Array.from({ length: 257 }, (_, i) => i % 256);
    expect(parseObjects(withKey('waveform', tooLong)).errors).toEqual(['/attachments/0/waveform invalid']);
  });

  it('refuses the first bad bar at /attachments/{i}/waveform/{j}, and checks no later bar', () => {
    for (const bar of [-1, 256, 1.5, '3', null]) {
      expect(parseObjects(withKey('waveform', [1, bar, 2])).errors).toEqual(['/attachments/0/waveform/1 invalid']);
    }
    expect(parseObjects(withKey('waveform', [1, -1, 300])).errors).toEqual(['/attachments/0/waveform/1 invalid']);
  });

  it('reports durationMs before waveform when both are bad', () => {
    const item = { blobId: BLOB, durationMs: 0, waveform: [] };
    expect(parseObjects([item]).errors).toEqual(['/attachments/0/durationMs invalid', '/attachments/0/waveform invalid']);
  });
});

describe('parseAttachmentIds', () => {
  it('keeps the old paths: the item is the field, and the limit is at /attachmentIds', () => {
    const ok: string[] = [BLOB, OTHER];
    const errors: FieldError[] = [];
    const list = parseAttachmentIds(ok, errors);
    expect(errors).toEqual([]);
    expect(list[1].blobIdPath).toBe('/attachmentIds/1');
    expect(list[1].blobId).toBe(OTHER);

    const bad = (raw: unknown[]) => {
      const e: FieldError[] = [];
      parseAttachmentIds(raw, e);
      return pairs(e);
    };
    expect(bad(['bad'])).toEqual(['/attachmentIds/0 invalid']);
    expect(bad([NIL])).toEqual(['/attachmentIds/0 invalid']);
    expect(bad([BLOB, BLOB])).toEqual(['/attachmentIds/1 duplicate']);
    expect(bad(Array.from({ length: 11 }, () => BLOB))).toEqual(['/attachmentIds too_many']);
    expect(bad(Array.from({ length: 10 }, (_, i) => uuidFor(i + 1)))).toEqual([]);
  });
});

describe('parseSendAttachments', () => {
  it('refuses both fields present, each not null, at /attachments, and reads neither', () => {
    const errors: FieldError[] = [];
    const list = parseSendAttachments({ attachments: [{ blobId: BLOB }], attachmentIds: [OTHER] }, errors);
    expect(pairs(errors)).toEqual(['/attachments invalid']);
    expect(list).toEqual([]);
    const emptyBoth: FieldError[] = [];
    parseSendAttachments({ attachments: [], attachmentIds: [] }, emptyBoth);
    expect(pairs(emptyBoth)).toEqual(['/attachments invalid']);
  });

  it('treats null or absent on either side as no attachments on that side', () => {
    for (const body of [{}, { attachments: null }, { attachmentIds: null, attachments: null }]) {
      const errors: FieldError[] = [];
      expect(parseSendAttachments(body, errors)).toEqual([]);
      expect(errors).toEqual([]);
    }
    const errors: FieldError[] = [];
    const list = parseSendAttachments({ attachmentIds: null, attachments: [{ blobId: BLOB }] }, errors);
    expect(errors).toEqual([]);
    expect(list[0].blobId).toBe(BLOB);
  });
});

describe('resolveSendAttachments', () => {
  it('returns exactly the four keys for an attachment without media', () => {
    const errors: FieldError[] = [];
    const blobs = new Map([[BLOB, blob()]]);
    const out = resolveSendAttachments(parseObjects([{ blobId: BLOB, durationMs: null }]).list, CALLER, (id) => blobs.get(id), errors);
    expect(errors).toEqual([]);
    expect(Object.keys(out[0]).sort()).toEqual(['blobId', 'contentType', 'filename', 'sizeBytes']);
  });

  it('returns durationMs and waveform only when the sender set them', () => {
    const errors: FieldError[] = [];
    const blobs = new Map([[BLOB, blob()]]);
    const list = parseObjects([{ blobId: BLOB, durationMs: 14_250, waveform: [0, 255] }]).list;
    const out = resolveSendAttachments(list, CALLER, (id) => blobs.get(id), errors);
    expect(errors).toEqual([]);
    expect(out).toEqual([
      { blobId: BLOB, filename: 'voice.webm', contentType: 'audio/webm', sizeBytes: 1234, durationMs: 14_250, waveform: [0, 255] },
    ]);
  });

  it('accepts any audio type and refuses a video type when media is set, at /attachments/{i}', () => {
    const cases: [string, boolean][] = [
      ['audio/webm', true],
      ['audio/mp4', true],
      ['audio/ogg', true],
      ['video/webm', false],
      ['text/plain', false],
    ];
    for (const [contentType, ok] of cases) {
      const errors: FieldError[] = [];
      const blobs = new Map([[BLOB, blob({ contentType })]]);
      resolveSendAttachments(parseObjects([{ blobId: BLOB, durationMs: 5 }]).list, CALLER, (id) => blobs.get(id), errors);
      expect(pairs(errors)).toEqual(ok ? [] : ['/attachments/0 invalid']);
    }
  });

  it('reports a non-audio blob with only a waveform too, and nothing is returned', () => {
    const errors: FieldError[] = [];
    const blobs = new Map([[BLOB, blob({ contentType: 'text/plain' })]]);
    const out = resolveSendAttachments(parseObjects([{ blobId: BLOB, waveform: [1, 2] }]).list, CALLER, (id) => blobs.get(id), errors);
    expect(pairs(errors)).toEqual(['/attachments/0 invalid']);
    expect(out).toEqual([]);
  });

  it('keeps the blob checks at /attachments/{i}/blobId: not ready, another org, another owner, unknown', () => {
    const cases: [Partial<SendableBlob> | null, string][] = [
      [{ status: 'pending' }, 'Attachment must be a ready blob in your organization.'],
      [{ orgId: '33333333-3333-4333-8333-333333333333' }, 'Attachment must be a ready blob in your organization.'],
      [{ ownerUserId: '44444444-4444-4444-8444-444444444444' }, 'Caller lacks viewer permission on this blob.'],
      [null, 'Attachment must be a ready blob in your organization.'],
    ];
    for (const [overrides, message] of cases) {
      const errors: FieldError[] = [];
      const blobs = new Map(overrides === null ? [] : [[BLOB, blob(overrides)]] as [string, SendableBlob][]);
      resolveSendAttachments(parseObjects([{ blobId: BLOB, durationMs: 5 }]).list, CALLER, (id) => blobs.get(id), errors);
      expect(errors).toEqual([{ field: '/attachments/0/blobId', code: 'invalid', message }]);
    }
  });

  it('checks the blob before the audio type, so a missing blob gives only the blobId error', () => {
    const errors: FieldError[] = [];
    resolveSendAttachments(parseObjects([{ blobId: BLOB, durationMs: 5 }]).list, CALLER, () => undefined, errors);
    expect(pairs(errors)).toEqual(['/attachments/0/blobId invalid']);
  });
});

describe('attachmentMediaSignature', () => {
  const att = (extra: Partial<AttachmentResponse> = {}): AttachmentResponse => ({
    blobId: BLOB,
    filename: 'voice.webm',
    contentType: 'audio/webm',
    sizeBytes: 1,
    ...extra,
  });

  it('is null without media, so attachments [{blobId}] and attachmentIds [blobId] compare the same', () => {
    expect(attachmentMediaSignature([att()])).toBeNull();
    expect(attachmentMediaSignature([])).toBeNull();
    expect(attachmentMediaSignature([att({ durationMs: null, waveform: null })])).toBeNull();
  });

  it('differs when the duration, the waveform or the presence of media differs', () => {
    const base = attachmentMediaSignature([att({ durationMs: 14_250, waveform: [1, 2] })]);
    expect(base).not.toBeNull();
    expect(attachmentMediaSignature([att({ durationMs: 14_250, waveform: [1, 2] })])).toBe(base);
    expect(attachmentMediaSignature([att({ durationMs: 14_251, waveform: [1, 2] })])).not.toBe(base);
    expect(attachmentMediaSignature([att({ durationMs: 14_250, waveform: [1, 3] })])).not.toBe(base);
    expect(attachmentMediaSignature([att({ durationMs: 14_250 })])).not.toBe(base);
    expect(attachmentMediaSignature([att()])).not.toBe(base);
  });
});
