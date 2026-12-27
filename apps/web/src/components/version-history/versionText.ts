/** What the history is of, in the texts that name it. */
export type VersionNoun = 'document' | 'sheet';

const CONTENT = { document: 'text', sheet: 'content' };

export const kindText = (noun: VersionNoun) => ({
  documentGone: `This ${noun} is not available any more.`,
  changed: `This ${noun} changed while restoring. Check the current list.`,
  // The server may still be committing when the list is read, so this says no more than the list does.
  notChanged: `The ${noun} has not changed so far. Open the history again and look before you retry.`,
  question: `The ${CONTENT[noun]} people see now is kept as a version.`,
  restored: `Restored. The ${CONTENT[noun]} it replaced is kept as a version.`,
  restoredNamed: (name: string) => `Restored. The ${CONTENT[noun]} it replaced is kept as "${name}".`,
});

/** The panel's messages (the plan's final texts). */
export const VERSION_TEXT = {
  ...kindText('document'),
  intro: 'Automatic versions disappear with time. Name a version to keep it.',
  empty: 'No versions yet. They appear as people edit, and you can name the current one.',
  listFailed: 'The version history could not be loaded.',
  previewFailed: 'This version could not be loaded.',
  nameLength: 'Name must be between 1 and 120 characters.',
  gone: 'That version is no longer there. This is the current list.',
  refused: 'Only editors can see the version history.',
  conflict: 'Someone else restored a version a moment ago. Check the list before you restore.',
  maybeUnsaved: 'This may not have been saved. Check the list before you try again.',
} as const;
