// The field checks of a new file, shared by `POST /v1/blobs`, Workspace upload-init and uploads in
// parts (which sends no `sha256`).
import {
  charLength,
  collectUnknownFields,
  type FieldError,
  fieldError,
  hasControlChars,
  trimWhitespace,
} from './http';

const MAX_FILENAME_CHARS = 255;
const MEDIA_PART_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

export interface NewFileFields {
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export interface NewBlobFields extends NewFileFields {
  sha256: string;
}

function isValidContentType(value: string): boolean {
  const slash = value.indexOf('/');
  if (slash <= 0 || value.indexOf('/', slash + 1) !== -1) return false;
  return MEDIA_PART_RE.test(value.slice(0, slash)) && MEDIA_PART_RE.test(value.slice(slash + 1));
}

/** Unknown-field and type errors of the filename, type and size; `allowedKeys` names the body's keys. */
export function fileShapeErrors(value: Record<string, unknown>, allowedKeys: ReadonlySet<string>): FieldError[] {
  const shapeErrors = collectUnknownFields(value, allowedKeys);
  if (!('filename' in value) || typeof value.filename !== 'string') {
    shapeErrors.push(fieldError('/filename', 'invalid_type', 'filename must be a string.'));
  }
  if (!('contentType' in value) || typeof value.contentType !== 'string') {
    shapeErrors.push(fieldError('/contentType', 'invalid_type', 'contentType must be a string.'));
  }
  if (
    !('sizeBytes' in value) ||
    typeof value.sizeBytes !== 'number' ||
    !Number.isSafeInteger(value.sizeBytes)
  ) {
    shapeErrors.push(fieldError('/sizeBytes', 'invalid_type', 'sizeBytes must be an integer.'));
  }
  return shapeErrors;
}

/** Unknown-field and type errors of a create-blob body; `allowedKeys` widens the plain blob keys. */
export function createBlobShapeErrors(value: Record<string, unknown>, allowedKeys: Set<string>): FieldError[] {
  const shapeErrors = fileShapeErrors(value, allowedKeys);
  if (!('sha256' in value) || typeof value.sha256 !== 'string') {
    shapeErrors.push(fieldError('/sha256', 'invalid_type', 'sha256 must be a string.'));
  }
  return shapeErrors;
}

/** Field validation of the filename, type and size of a body whose shape already passed. */
export function fileFieldErrors(value: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = [];
  const filename = trimWhitespace(value.filename as string);
  if (filename.length === 0) {
    errors.push(fieldError('/filename', 'required', 'Must not be empty.'));
  } else if (charLength(filename) > MAX_FILENAME_CHARS) {
    errors.push(fieldError('/filename', 'too_long', 'Must be at most 255 characters.'));
  } else if (filename.includes('/') || filename.includes('\\') || hasControlChars(filename)) {
    errors.push(fieldError('/filename', 'invalid_format', 'Must not contain slashes or control characters.'));
  }

  const contentType = (value.contentType as string).toLowerCase();
  if (!isValidContentType(contentType)) {
    errors.push(fieldError('/contentType', 'invalid_format', 'Must be a valid media type such as application/pdf.'));
  }

  const sizeBytes = value.sizeBytes as number;
  if (sizeBytes < 1) {
    errors.push(fieldError('/sizeBytes', 'out_of_range', 'Must be at least 1 byte.'));
  }

  return errors;
}

/** Field validation of a create-blob body whose shape already passed. */
export function createBlobFieldErrors(value: Record<string, unknown>): FieldError[] {
  const errors = fileFieldErrors(value);
  if (!SHA256_RE.test(value.sha256 as string)) {
    errors.push(fieldError('/sha256', 'invalid_format', 'Must be 64 hexadecimal characters.'));
  }
  return errors;
}

/** The normalized fields of a validated body without a `sha256`. */
export function newFileFields(value: Record<string, unknown>): NewFileFields {
  return {
    filename: trimWhitespace(value.filename as string),
    contentType: (value.contentType as string).toLowerCase(),
    sizeBytes: value.sizeBytes as number,
  };
}

/** The normalized fields of a validated create-blob body. */
export function newBlobFields(value: Record<string, unknown>): NewBlobFields {
  return { ...newFileFields(value), sha256: (value.sha256 as string).toLowerCase() };
}
