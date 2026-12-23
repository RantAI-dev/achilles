import type { OfficeImportFormat } from '../../../api/clients/officeImports';

/** One "Import …" entry of Drive's New menu. The menu and the dialog read everything from here. */
export interface OfficeImportKind {
  id: string;
  menuLabel: string;
  title: string;
  files: readonly { ending: string; format: OfficeImportFormat; maxBytes: number }[];
  /** Words for the feature keys an import reports as left out or changed. */
  leftOut: Readonly<Record<string, string>>;
}

const MIB = 1024 * 1024;

export const WORD_IMPORT_KIND: OfficeImportKind = {
  id: 'word',
  menuLabel: 'Import a Word document',
  title: 'Import a Word document',
  files: [{ ending: '.docx', format: 'docx', maxBytes: 25 * MIB }],
  leftOut: {
    comments: 'Comments',
    trackedChanges: 'Tracked changes (accepted, so only the result is kept)',
    headersFooters: 'Headers and footers',
    pageLayout: 'Page layout settings',
    footnotes: 'Footnotes (moved to the end of the document)',
    textBoxes: 'Text boxes (kept as plain text)',
    tableOfContents: 'Tables of contents',
    equations: 'Equations (kept as plain text)',
    drawings: 'Drawings and shapes',
    charts: 'Charts',
    embeddedObjects: 'Embedded objects',
    macros: 'Macros',
    images: 'Pictures that could not be imported',
    externalImages: 'Pictures linked from outside the file',
    links: 'Links that could not be kept',
    internalLinks: 'Links to places inside the document',
    textColors: 'Text colors',
    fonts: 'Fonts',
    alignment: 'Text alignment',
    superSubscript: 'Superscript and subscript',
    hiddenText: 'Hidden text',
    symbols: 'Symbols',
    numbering: 'List numbering (simplified)',
    listLevels: 'List levels (simplified)',
    tables: 'Tables (simplified)',
  },
};

/**
 * The kinds the menu offers. `office.import` is announced once any format imports, so a kind is
 * added here by the change that gives the server its importer; before that its start answers 400.
 */
export const OFFICE_IMPORT_KINDS: readonly OfficeImportKind[] = [];
