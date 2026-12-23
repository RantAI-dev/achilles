// Whether a file chosen as a new version is of another type than the current one, and the words for both.
import { filenameExtension, normalizedContentType } from './filePreviewKind';

export interface NamedFile {
  filename: string;
  contentType: string;
}

/** Extensions that name one type. */
const SAME_TYPE: Record<string, string> = { jpg: 'jpeg', htm: 'html', tif: 'tiff', yml: 'yaml', markdown: 'md' };

const extensionType = (file: NamedFile) => {
  const extension = filenameExtension(file.filename);
  return SAME_TYPE[extension] ?? extension;
};

/** "a PDF", "an MP4": the article follows the first letter as it is spelled out. */
const withArticle = (type: string) => `${/^[AEFHILMNORSX]/.test(type) ? 'an' : 'a'} ${type}`;

/**
 * The question to ask before `next` replaces `current`, or null when both are of one type. Names
 * decide, since a browser's content type for one kind of file differs between systems; content types
 * decide where a name has no extension.
 */
export function typeChangeQuestion(current: NamedFile, next: NamedFile): string | null {
  const [from, to] = [extensionType(current), extensionType(next)];
  if (from && to) {
    return from === to ? null : `Replace ${withArticle(from.toUpperCase())} with ${withArticle(to.toUpperCase())}?`;
  }
  return normalizedContentType(current.contentType) === normalizedContentType(next.contentType)
    ? null
    : 'Replace this file with one of another type?';
}
