// The full document schema and how each extension is configured. Every node a stored document may
// hold is here from the start, also the ones without a button, so nothing loaded is unknown.
import { Extension, type Extensions } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Mention } from '@tiptap/extension-mention';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { StarterKit } from '@tiptap/starter-kit';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { isAllowedUrl, isBareAddress } from './attributeRules';
import { composedStep } from './composedStep';
import { plainPasteProps } from './plainPaste';

// Plugins of the same priority run last-registered first. So this one, listed after every extension
// that handles a paste, runs before them and after those a part adds to the editor.
const PlainInput = Extension.create({
  name: 'plainInput',
  addProseMirrorPlugins: () => [plainPasteProps()],
});

// The file orders `code` after every other mark, and the schema orders marks by priority.
const Kit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((part) => (part.name === 'code' ? part.extend({ priority: 99 }) : part));
  },
});

const DocTaskItem = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      id: { default: null, keepOnSplit: false, rendered: false },
    };
  },
}).configure({ nested: true });

// No parse rule and no input rule: an image is only ever what a stored document holds. It is not
// loaded yet, so its place shows a box with its text alternative.
const DocImage = Image.extend({
  parseHTML: () => [],
  addInputRules: () => [],
  // A node view of Tiptap would win over the plugin of a part.
  addNodeView: null,
  renderHTML({ node }) {
    return ['div', { 'data-doc-image': '', role: 'img', 'aria-label': (node.attrs.alt as string | null) || 'Image' }];
  },
}).configure({ inline: false, allowBase64: false, resize: false });

// Tab in a table belongs to the part that can change one. The library's own Tab adds a row with a
// command that writes a row into a row when the table is uneven.
const DocTable = Table.extend({
  addKeyboardShortcuts() {
    const { Tab: _next, 'Shift-Tab': _previous, ...others } = this.parent?.() ?? {};
    return others;
  },
}).configure({ resizable: false });

const mentionText = (label: unknown) => `@${typeof label === 'string' ? label : ''}`;

// Without the suggestion plugin: there is no list to pick from yet.
const DocMention = Mention.extend({ addProseMirrorPlugins: () => [] }).configure({
  renderText: ({ node }) => mentionText(node.attrs.label),
  renderHTML: ({ options, node }) => ['span', options.HTMLAttributes, mentionText(node.attrs.label)],
});

// Tiptap adds a second content check that stays off for good once it has failed, and it fails on marks
// two people merged, which can be shown. The binding's own check covers what cannot be, and recovers.
const DocCollaboration = Collaboration.extend({
  addProseMirrorPlugins() {
    const own = (this.parent?.() ?? []).filter(
      (plugin) => !(plugin as unknown as { key: string }).key.startsWith('filterInvalidContent'),
    );
    return [...own, composedStep((state) => yUndoPluginKey.getState(state)?.undoManager)];
  },
});

/** With `document`, the editor is bound to its fragment; without, this is the schema alone. */
export function docExtensions({ document }: { document?: Y.Doc } = {}): Extensions {
  return [
    Kit.configure({
      // The binding has its own undo, and a trailing paragraph is a change nobody made.
      undoRedo: false,
      trailingNode: false,
      link: {
        openOnClick: false,
        linkOnPaste: false,
        // As the link popover does with an address typed without a scheme.
        defaultProtocol: 'https',
        // Autolink asks about the address as typed, before it adds the scheme.
        isAllowedUri: (url) => isAllowedUrl(url) || isBareAddress(url),
      },
    }),
    TaskList,
    DocTaskItem,
    DocTable,
    TableRow,
    TableHeader,
    TableCell,
    DocImage,
    DocMention,
    PlainInput,
    ...(document ? [DocCollaboration.configure({ document, field: 'default' })] : []),
  ];
}
