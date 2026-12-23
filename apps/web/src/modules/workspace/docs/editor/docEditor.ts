// The editor of one shared document. It never sets content: what it shows is the document's.
import { Editor, type Extensions } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { DocSession } from '../../../../lib/docSync/types';
import { CleanDocument } from './cleanDocument';
import { docExtensions } from './extensions';
import { OwnChanges } from './ownChanges';
import type { DocEditorEvent, DocEditorHandle } from './parts';

export interface DocEditorOptions {
  /** Loaded already: an empty editor would be shown for a document that is not. */
  doc: Y.Doc;
  editable: boolean;
  element?: Element;
  /** Plugins of the parts. They see a paste or a drop before the editor does. */
  extensions?: Extensions;
  /** The document holds what the schema cannot show. The editor is read-only until it is mended. */
  onBroken?: () => void;
  onMended?: () => void;
}

export function createDocEditor(options: DocEditorOptions): Editor {
  const { doc, editable, element, extensions = [], onBroken, onMended } = options;
  let broken = false;
  const editor = new Editor({
    element: element ?? document.createElement('div'),
    extensions: [...docExtensions({ document: doc }), OwnChanges, CleanDocument, ...extensions],
    editable,
    // Without it the binding deletes from the shared document what it cannot show, also for a viewer.
    enableContentCheck: true,
    // They would delete the selection of another editor whose text is dropped here.
    enablePasteRules: false,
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

export interface FollowOptions {
  extensions?: (doc: Y.Doc) => Extensions;
  element?: Element;
}

/** One editor for each document object the session holds, editable while the session says so. */
export function followSession(session: DocSession, { extensions, element }: FollowOptions = {}): DocEditorHandle {
  let editor: Editor | null = null;
  let doc: Y.Doc | null = null;
  let broken = false;
  const changes = new Set<() => void>();
  const events = new Set<(event: DocEditorEvent) => void>();
  const report = (kind: 'broken' | 'mended') => {
    broken = kind === 'broken';
    for (const run of events) run({ kind });
  };
  const create = (of: Y.Doc, editable: boolean) =>
    createDocEditor({
      doc: of,
      editable,
      element,
      extensions: extensions?.(of),
      onBroken: () => report('broken'),
      onMended: () => report('mended'),
    });
  const follow = () => {
    const snapshot = session.getSnapshot();
    if (snapshot.doc !== doc) {
      // A reload or a restore: what the old editor holds belongs to the old document.
      editor?.destroy();
      // Nothing else would take back a report about an editor that is gone.
      if (broken) report('mended');
      doc = snapshot.doc;
      editor = doc && create(doc, snapshot.editable);
      for (const run of changes) run();
    } else if (editor && editor.options.editable !== snapshot.editable) {
      editor.setEditable(snapshot.editable, false);
    }
  };
  const unsubscribe = session.subscribe(follow);
  follow();
  return {
    getEditor: () => editor,
    subscribe(run) {
      changes.add(run);
      return () => changes.delete(run);
    },
    onEvent(run) {
      events.add(run);
      if (broken) run({ kind: 'broken' });
      return () => events.delete(run);
    },
    destroy() {
      unsubscribe();
      changes.clear();
      events.clear();
      editor?.destroy();
      editor = null;
      doc = null;
    },
  };
}
