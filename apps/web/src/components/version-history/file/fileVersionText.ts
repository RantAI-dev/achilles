/** The messages of a file's version history. */
export const FILE_VERSION_TEXT = {
  rule: 'Old versions are deleted after 30 days, or when 100 newer ones exist, unless kept forever.',
  choose: 'Choose a version to see it.',
  offline: 'No connection. The version history could not be loaded.',
  outOfDate: 'This list may be out of date.',
  offlinePreview: 'No connection. The preview appears when you are back online.',
  fileGone: 'This file is not available any more.',
  trashed: 'This file is in Trash. Restore it from Trash to see its versions.',
  noHistory: 'This file has no version history.',
  question: 'The current version stays in the history.',
  restored: (from: number, made: number) =>
    `Version ${from} is restored as version ${made}. The version it replaced stays in the history.`,
  nowCurrent: (version: number) => `Version ${version} is now the current version.`,
  newer: 'This file has a newer version now. Check the list, then decide again.',
  changed: 'This file changed while restoring. Check the current list.',
  // The server may still be committing when the list is read, so this says no more than the list does.
  notChanged: 'The file has not changed so far. Open the history again and look before you retry.',
  maybeUnsaved: 'This may not have been saved. Check the list before you try again.',
  offlineUnsaved: 'No connection. This may not have been saved. Check the list before you try again.',
  offlineDownload: 'No connection. The file was not downloaded.',
  kept: (version: number) => `Version ${version} is kept forever.`,
  notKept: (version: number) => `Version ${version} is no longer kept forever.`,
  unpinQuestion: 'This version is past its 30 days. If you stop keeping it, it is deleted 24 hours later.',
  full: (limit: number) => `${limit} versions are kept forever already. Stop keeping one to keep this one.`,
} as const;
