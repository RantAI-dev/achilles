// The editor of one shared document. It never sets content: what it shows is the document's.
import { Editor, type Extensions } from '@tiptap/core';
import type * as Y from 'yjs';
import type { DocClock, DocSession } from '../../../../lib/docSync/types';
import { CleanDocument } from './cleanDocument';
import { docExtensions } from './extensions';
import { mending } from './mend';
import { OwnChanges } from './ownChanges';
import type { DocEditorEvent, DocEditorHandle } from './parts';

const systemClock: DocClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/** Taken from outside so a test can move time. */
export interface DocEditorTiming {
  clock?: DocClock;
  /** From 0 to 1, as `Math.random`. */
  random?: () => number;
}

export interface DocEditorOptions extends DocEditorTiming {
  /** Loaded already: an empty editor would be shown for a document that is not. */
  doc: Y.Doc;
  editable: boolean;
  element?: Element;
  /** Plugins of the parts. They see a paste or a drop before the editor does. */
  extensions?: Extensions;
  /** The document holds what cannot be shown. The editor is read-only until it is mended. */
  onBroken?: () => void;
  onMended?: () => void;
}

export function createDocEditor(options: DocEditorOptions): Editor {
  const { doc, editable, element, extensions = [], onBroken, onMended } = options;
  const { clock = systemClock, random = Math.random } = options;
  return new Editor({
    element: element ?? document.createElement('div'),
    extensions: [
      ...docExtensions({ document: doc }),
      mending({ doc, clock, random, onBroken, onMended }),
      OwnChanges,
      CleanDocument,
      ...extensions,
    ],
    editable,
    // Without it the binding deletes from the shared document what it cannot show, also for a viewer.
    enableContentCheck: true,
    // They would delete the selection of another editor whose text is dropped here.
    enablePasteRules: false,
    // The mending reports it, and sees the document become valid again. Without a handler Tiptap throws.
    onContentError: () => {},
  });
}

export interface FollowOptions extends DocEditorTiming {
  extensions?: (doc: Y.Doc) => Extensions;
  element?: Element;
}

/** One editor for each document object the session holds, editable while the session says so. */
export function followSession(session: DocSession, options: FollowOptions = {}): DocEditorHandle {
  const { extensions, element, clock, random } = options;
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
      clock,
      random,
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
