// Which in-app preview a Drive file gets, from its declared content type (lowercased) plus the
// filename extension, used only to pick text kinds. The previewable media types are the server's
// inline-safe set (crates/achilles-blobs mime_policy INLINE_SAFE_ALLOWLIST): the four raster
// images, MP4/WebM video and MP3/OGG/WAV/MP4/WebM audio. A declared PDF previews on a canvas
// from its attachment bytes; HTML, SVG, XML, archives and everything unknown are download-only.

export type FilePreviewKind = 'image' | 'video' | 'audio' | 'text' | 'pdf' | 'office' | 'download';

/** Plain text previews stop here: over this many bytes the file is download-only. */
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** PDF previews stop at the server's default max blob size (25 MiB): over it, download only. */
export const PDF_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);
const AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
]);
const OFFICE_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);
const TEXT_TYPES = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json', 'text/json']);
const TEXT_EXTENSIONS = new Set(['txt', 'csv', 'md', 'markdown', 'json']);

/** The declared type without parameters, lowercased (`image/PNG; x=1` is `image/png`). */
export function normalizedContentType(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

function filenameExtension(filename: string | null | undefined): string {
  const name = (filename ?? '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : '';
}

/** Whether the declared type or the extension names a text kind, before any size cap. */
export function isTextFileKind(contentType: string | null | undefined, filename: string | null | undefined): boolean {
  const declared = normalizedContentType(contentType);
  if (TEXT_TYPES.has(declared)) return true;
  // A declared non-text type decides: the extension only rescues an unnamed or generic type.
  if (declared !== '' && declared !== 'application/octet-stream') return false;
  return TEXT_EXTENSIONS.has(filenameExtension(filename));
}

/** The preview kind for one file: media and Office by declared type, text by type or extension. */
export function filePreviewKind(input: {
  contentType?: string | null;
  filename?: string | null;
  sizeBytes?: number | null;
}): FilePreviewKind {
  const declared = normalizedContentType(input.contentType);
  if (IMAGE_TYPES.has(declared)) return 'image';
  if (VIDEO_TYPES.has(declared)) return 'video';
  if (AUDIO_TYPES.has(declared)) return 'audio';
  if (declared === 'application/pdf') {
    const size = input.sizeBytes;
    if (size !== null && size !== undefined && Number.isFinite(size) && size > PDF_PREVIEW_MAX_BYTES) {
      return 'download';
    }
    return 'pdf';
  }
  if (OFFICE_TYPES.has(declared)) return 'office';
  if (isTextFileKind(input.contentType, input.filename)) {
    const size = input.sizeBytes;
    if (size !== null && size !== undefined && Number.isFinite(size) && size > TEXT_PREVIEW_MAX_BYTES) {
      return 'download';
    }
    return 'text';
  }
  return 'download';
}
