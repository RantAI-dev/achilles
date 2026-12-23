/** The screen's words for a failed import, chosen by `code`: the server's own text is never shown. */
const WORDS: Readonly<Record<string, string>> = {
  invalid_request: 'This file could not be imported. It may be damaged, or hold something that is not safe to open.',
  permission_denied: 'You do not have permission to add files here.',
  not_found: 'The import could not be found. Choose the file again.',
  conflict: 'This upload was already used for another import. Choose the file again.',
  workspace_storage_limit_reached:
    'Your organization has reached its Workspace storage limit. Delete files or empty Trash to free space.',
  payload_too_large: 'This file is too large to import, or holds too much once unpacked.',
  unsupported_media_type: 'What is in this file does not match its ending. Choose another file.',
  unavailable: 'The server is busy or cannot be reached. Try again in a moment.',
  upstream_failed: 'The file did not reach storage. Try again.',
  rate_limited: 'Too many requests. Wait a moment, then try again.',
  internal: 'Something went wrong on the server while importing. Try again.',
  timeout: 'The import took too long. Try again.',
};

export function importErrorText(code: string): string {
  return Object.hasOwn(WORDS, code) ? WORDS[code] : 'The import failed. Try again.';
}
