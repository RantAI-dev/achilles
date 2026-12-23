// How the parts of the document editor fit together. The screen knows only these types and the list of
// parts, so carets, images, tables and comments can each live in their own folder.
import type { Editor, Extensions } from '@tiptap/core';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import type * as Y from 'yjs';
import type { Access } from '../../../../api/access';
import type { PmNode } from '../../../../lib/docCodec';
import type { DocSession, DocSnapshot } from '../../../../lib/docSync/types';

/** What the editor reports besides the session's own notices. */
export type DocEditorEvent =
  /** The document holds something this editor cannot show: it is read-only until `mended`. */
  | { kind: 'broken' }
  | { kind: 'mended' }
  /** The change was not made, because it could not be sent. */
  | { kind: 'changeTooLarge' }
  /** The undo or redo step was not made. `text` is what it would have brought back. */
  | { kind: 'stepTooLarge'; text: PmNode[] }
  /** Text of this person went with a block that somebody else changed at the same moment. */
  | { kind: 'textLost'; text: PmNode[] };

/** The editor of one session. A reload or a restore brings a new `Editor` object. */
export interface DocEditorHandle {
  /** Null until the document has loaded. */
  getEditor(): Editor | null;
  /** Runs when `getEditor()` returns another object. */
  subscribe(run: () => void): () => void;
  onEvent(run: (event: DocEditorEvent) => void): () => void;
  destroy(): void;
}

export interface DocPartContext {
  assetId: string;
  me: { id: string; name: string };
  session: DocSession;
}

export interface DocPartProps extends DocPartContext {
  editor: Editor;
  snapshot: DocSnapshot;
}

export interface SlashItem {
  id: string;
  label: string;
  /** Other words that find it. */
  keywords: readonly string[];
  icon: LucideIcon;
  group: 'text' | 'lists' | 'insert';
  /** Whether it can run at this place; an item without it always can. Where it cannot, it is not offered. */
  canRun?(editor: Editor): boolean;
  /** The typed `/word` is already gone. */
  run(editor: Editor): void;
}

export interface DocPart {
  readonly name: string;
  /**
   * Plugins for the editor of one `Y.Doc`. They never add or change a node, a mark or an attribute: the
   * schema is complete. They come before the editor's own paste and drop handling, so a part may take a
   * paste first. Another look for a node is a plugin with `nodeViews`.
   */
  extensions?(context: DocPartContext, doc: Y.Doc): Extensions;
  /** Buttons at the end of the toolbar, in the order of the list. */
  Toolbar?: ComponentType<DocPartProps>;
  slashItems?: readonly SlashItem[];
  /** In the bar above the text, on the right: who is here. */
  Header?: ComponentType<DocPartProps>;
  /** Over the text, placed by the part itself: a menu on a selection, table controls. */
  Overlay?: ComponentType<DocPartProps>;
  /** Beside the text on a wide screen, a sheet on a narrow one. */
  Rail?: ComponentType<DocPartProps>;
  /** Whether this person has a `Rail` at all; without one, nobody keeps an empty place for it. */
  hasRail?(snapshot: DocSnapshot, canAccess: Access['canAccess']): boolean;
}
