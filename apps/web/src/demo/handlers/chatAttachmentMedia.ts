// The attachments of a send on the demo transport (W4-24). It mirrors
// crates/achilles-message/src/attachment_input.rs: the same field paths, codes, order and bounds, so
// the chat contract suite gets the same answer from both transports. Keep the two in step.

import type { AttachmentResponse, BlobRecord } from '../chatStore';
import { type FieldError, fieldError, parseUuid } from '../http';
import { isPlainObject, NIL_UUID } from './chatShared';

/** The most items in one `attachments` or `attachmentIds` list. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** The longest `durationMs`: 24 hours. The shortest is 1 ms. */
export const MAX_DURATION_MS = 86_400_000;
/** The most bars in a waveform. Each bar is an integer from 0 to 255. */
export const MAX_WAVEFORM_BARS = 256;

const OBJECT_KEYS = new Set(['blobId', 'durationMs', 'waveform']);

/** One attachment of a send before its blob is looked up. `blobId` is null when the item failed its own checks. */
export interface ParsedAttachment {
  /** `/attachments/0`, or `/attachmentIds/0`. */
  itemPath: string;
  /** `/attachments/0/blobId`, or the item path for the old `attachmentIds` field. */
  blobIdPath: string;
  /** The canonical lower-case id, or null. */
  blobId: string | null;
  durationMs: number | null;
  waveform: number[] | null;
}

/** The blob fields a send reads. */
export type SendableBlob = Pick<
  BlobRecord,
  'id' | 'orgId' | 'ownerUserId' | 'filename' | 'contentType' | 'sizeBytes' | 'status'
>;

type ListName = 'attachments' | 'attachmentIds';

function pathsFor(list: ListName, index: number): Pick<ParsedAttachment, 'itemPath' | 'blobIdPath'> {
  const itemPath = `/${list}/${index}`;
  return { itemPath, blobIdPath: list === 'attachments' ? `${itemPath}/blobId` : itemPath };
}

function unchecked(list: ListName, index: number): ParsedAttachment {
  return { ...pathsFor(list, index), blobId: null, durationMs: null, waveform: null };
}

/** A list over the limit. Its items are placeholders, so the send still counts as having attachments. */
function refused(list: ListName): ParsedAttachment[] {
  return Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => unchecked(list, index));
}

/** One blob id: a UUID that is not nil, and not repeated earlier in the send. */
function checkBlobId(raw: unknown, blobIdPath: string, seen: Set<string>, errors: FieldError[]): string | null {
  const id = typeof raw === 'string' ? parseUuid(raw) : null;
  if (id === null || id === NIL_UUID) {
    errors.push(fieldError(blobIdPath, 'invalid', 'Use a valid attachment id.'));
    return null;
  }
  if (seen.has(id)) {
    errors.push(fieldError(blobIdPath, 'duplicate', 'Duplicate attachment id.'));
    return null;
  }
  seen.add(id);
  return id;
}

/**
 * `durationMs`: absent or null for none, otherwise an integer from 1 to 86400000. The demo cannot tell
 * `1.0` from `1` after JSON.parse, so `1.0` passes here; the server refuses it.
 */
function checkDuration(raw: unknown, itemPath: string, errors: FieldError[]): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_DURATION_MS) return raw;
  errors.push(
    fieldError(`${itemPath}/durationMs`, 'invalid', 'Use a whole number of milliseconds from 1 to 86400000.')
  );
  return null;
}

/**
 * `waveform`: absent or null for none, otherwise 1 to 256 integers from 0 to 255. A list of the wrong
 * length is one error at the waveform. The first bad entry is an error at its index, and the entries
 * after it are not checked.
 */
function checkWaveform(raw: unknown, itemPath: string, errors: FieldError[]): number[] | null {
  if (raw === undefined || raw === null) return null;
  const path = `${itemPath}/waveform`;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WAVEFORM_BARS) {
    errors.push(fieldError(path, 'invalid', 'Use a waveform of 1 to 256 whole numbers from 0 to 255.'));
    return null;
  }
  const bars: number[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const bar: unknown = raw[index];
    if (typeof bar !== 'number' || !Number.isInteger(bar) || bar < 0 || bar > 255) {
      errors.push(fieldError(`${path}/${index}`, 'invalid', 'Use whole numbers from 0 to 255.'));
      return null;
    }
    bars.push(bar);
  }
  return bars;
}

function parseObject(index: number, item: unknown, seen: Set<string>, errors: FieldError[]): ParsedAttachment {
  const paths = pathsFor('attachments', index);
  if (!isPlainObject(item)) {
    errors.push(fieldError(paths.itemPath, 'invalid', 'Each attachment must be an object.'));
    return unchecked('attachments', index);
  }
  if (Object.keys(item).some((key) => !OBJECT_KEYS.has(key))) {
    errors.push(fieldError(paths.itemPath, 'invalid', 'An attachment takes only blobId, durationMs and waveform.'));
  }
  return {
    ...paths,
    blobId: checkBlobId(item.blobId, paths.blobIdPath, seen, errors),
    durationMs: checkDuration(item.durationMs, paths.itemPath, errors),
    waveform: checkWaveform(item.waveform, paths.itemPath, errors),
  };
}

/** `attachmentIds`: at most 10 distinct, valid, non-nil ids. Paths and codes are the ones it always had. */
export function parseAttachmentIds(raw: readonly unknown[], errors: FieldError[]): ParsedAttachment[] {
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    errors.push(fieldError('/attachmentIds', 'too_many', 'Attach at most 10 files per message.'));
    return refused('attachmentIds');
  }
  const seen = new Set<string>();
  return raw.map((id, index) => {
    const paths = pathsFor('attachmentIds', index);
    return { ...paths, blobId: checkBlobId(id, paths.blobIdPath, seen, errors), durationMs: null, waveform: null };
  });
}

/** `attachments`: a list of at most 10 objects. Not a list is `invalid`; a list over the limit is `too_many`, and no item is checked. */
export function parseAttachmentObjects(value: unknown, errors: FieldError[]): ParsedAttachment[] {
  if (!Array.isArray(value)) {
    errors.push(fieldError('/attachments', 'invalid', 'Attachments must be a list of objects.'));
    return [];
  }
  if (value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    errors.push(fieldError('/attachments', 'too_many', 'Attach at most 10 files per message.'));
    return refused('attachments');
  }
  const seen = new Set<string>();
  return value.map((item, index) => parseObject(index, item, seen, errors));
}

/**
 * The attachments of a send, from either field. Both present (each not null) is `/attachments`
 * `invalid`, and neither list is read. A null or absent field means no attachments.
 */
export function parseSendAttachments(body: Record<string, unknown>, errors: FieldError[]): ParsedAttachment[] {
  const ids = body.attachmentIds ?? null;
  const objects = body.attachments ?? null;
  if (ids !== null && objects !== null) {
    errors.push(fieldError('/attachments', 'invalid', 'Send attachments or attachmentIds, not both.'));
    return [];
  }
  if (ids !== null) return Array.isArray(ids) ? parseAttachmentIds(ids, errors) : [];
  if (objects !== null) return parseAttachmentObjects(objects, errors);
  return [];
}

/**
 * Checks each parsed attachment against its blob and returns the attachments the message stores, in
 * request order. A media key appears only when the sender set it, so an attachment without media has
 * exactly blobId, filename, contentType and sizeBytes.
 */
export function resolveSendAttachments(
  list: readonly ParsedAttachment[],
  caller: { orgId: string; userId: string },
  findBlob: (blobId: string) => SendableBlob | undefined,
  errors: FieldError[]
): AttachmentResponse[] {
  const out: AttachmentResponse[] = [];
  for (const item of list) {
    if (item.blobId === null) continue;
    const blob = findBlob(item.blobId);
    if (!blob || blob.orgId !== caller.orgId || blob.status !== 'ready') {
      errors.push(fieldError(item.blobIdPath, 'invalid', 'Attachment must be a ready blob in your organization.'));
      continue;
    }
    if (blob.ownerUserId !== caller.userId) {
      errors.push(fieldError(item.blobIdPath, 'invalid', 'Caller lacks viewer permission on this blob.'));
      continue;
    }
    // The declared type decides, as on the server: a sniffed type can be missing for valid audio.
    const hasMedia = item.durationMs !== null || item.waveform !== null;
    if (hasMedia && !blob.contentType.startsWith('audio/')) {
      errors.push(fieldError(item.itemPath, 'invalid', 'durationMs and waveform need an audio attachment.'));
      continue;
    }
    const attachment: AttachmentResponse = {
      blobId: blob.id,
      filename: blob.filename,
      contentType: blob.contentType,
      sizeBytes: blob.sizeBytes,
    };
    if (item.durationMs !== null) attachment.durationMs = item.durationMs;
    if (item.waveform !== null) attachment.waveform = [...item.waveform];
    out.push(attachment);
  }
  return out;
}

/**
 * The media part of the idempotency comparison (docs/chat.md, "Idempotency normalization"). It is null
 * when no attachment carries media, so a send without media compares as it did before, and
 * `attachments: [{ blobId }]` matches `attachmentIds: [blobId]`. With media, it lists
 * `[blobId, durationMs, waveform]` for each attachment in request order, with null for an absent value.
 */
export function attachmentMediaSignature(attachments: readonly AttachmentResponse[]): string | null {
  const hasMedia = (a: AttachmentResponse) => (a.durationMs ?? null) !== null || (a.waveform ?? null) !== null;
  if (!attachments.some(hasMedia)) return null;
  return JSON.stringify(attachments.map((a) => [a.blobId, a.durationMs ?? null, a.waveform ?? null]));
}
