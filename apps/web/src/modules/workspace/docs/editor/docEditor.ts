// The editor of one shared document. It never sets content: what it shows is the document's.
import { Editor } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { DocSession } from '../../../../lib/docSync/types';
import { CleanDocument } from './cleanDocument';
import { docExtensions } from './extensions';
import { OwnChanges } from './ownChanges';

export interface DocEditorOptions {
  /** Loaded already: an empty editor would be shown for a document that is not. */
  doc: Y.Doc;
  editable: boolean;
  element?: HTMLElement;
  /** The document holds what the schema cannot show. The editor is read-only until it is mended. */
  onBroken?: () => void;
  onMended?: () => void;
}

export function createDocEditor({ doc, editable, element, onBroken, onMended }: DocEditorOptions): Editor {
  let broken = false;
  const editor = new Editor({
    element: element ?? document.createElement('div'),
    extensions: [...docExtensions({ document: doc }), OwnChanges, CleanDocument],
    editable,
    // Without it the binding deletes from the shared document what it cannot show, also for a viewer.
    enableContentCheck: true,
    onContentError: () => {
      if (broken) return;
      broken = true;
      onBroken?.();
    },
  });
  editor.on('transaction', () => {
    if (!broken || ySyncPluginKey.getState(editor.state)?.binding.invalidContentError !== null) return;
    broken = false;
    onMended?.();
  });
  return editor;
}

export interface FollowOptions extends Pick<DocEditorOptions, 'element' | 'onBroken' | 'onMended'> {
  /** Called with each new editor, and with null while the session has no document. */
  onEditor?: (editor: Editor | null) => void;
}

export interface Following {
  readonly editor: Editor | null;
  /** Unsubscribes and destroys the editor. */
  stop(): void;
}

/** One editor for each document object the session holds, editable while the session says so. */
export function followSession(session: DocSession, { onEditor, ...options }: FollowOptions = {}): Following {
  let editor: Editor | null = null;
  let doc: Y.Doc | null = null;
  const follow = () => {
    const snapshot = session.getSnapshot();
    if (snapshot.doc !== doc) {
      // A reload or a restore: what the old editor holds belongs to the old document.
      editor?.destroy();
      doc = snapshot.doc;
      editor = doc && createDocEditor({ ...options, doc, editable: snapshot.editable });
      onEditor?.(editor);
    } else if (editor && editor.options.editable !== snapshot.editable) {
      editor.setEditable(snapshot.editable, false);
    }
  };
  const unsubscribe = session.subscribe(follow);
  follow();
  return {
    get editor() {
      return editor;
    },
    stop() {
      unsubscribe();
      editor?.destroy();
      editor = null;
      doc = null;
    },
  };
}
