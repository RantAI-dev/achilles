// What the `/` menu offers: the toolbar's commands on the block, then what the parts add.
import type { Editor } from '@tiptap/core';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
// `docParts` imports this menu's part in turn, so the list is only read once the menu opens.
import { DOC_PARTS } from '../docParts';
import type { SlashItem } from '../editor/parts';
import type { Suggestion } from '../suggest/suggest';
import { BLOCK_ACTIONS, LIST_ACTIONS, TEXT_ACTIONS, type BlockCommand } from '../toolbarActions';

export interface MenuItem extends SlashItem {
  /** Set for a command of the toolbar. */
  action?: BlockCommand;
}

export const GROUPS = [
  { id: 'text', label: 'Text' },
  { id: 'lists', label: 'Lists' },
  { id: 'insert', label: 'Insert' },
] as const;

/** Other words that find a command, by the name the toolbar gives it. */
const KEYWORDS: Record<string, readonly string[]> = {
  Text: ['paragraph', 'plain'],
  'Heading 1': ['h1', 'title'],
  'Heading 2': ['h2', 'subtitle'],
  'Heading 3': ['h3', 'subheading'],
  'Bulleted list': ['ul', 'unordered', 'bullet'],
  'Numbered list': ['ol', 'ordered'],
  Checklist: ['todo', 'task', 'checkbox'],
  Quote: ['blockquote', 'citation'],
  'Code block': ['snippet', 'pre'],
  Divider: ['hr', 'rule', 'line', 'separator'],
};

const commands = (group: SlashItem['group'], actions: BlockCommand[]): MenuItem[] =>
  actions.map((action) => ({
    id: action.label,
    label: action.label,
    keywords: KEYWORDS[action.label] ?? [],
    icon: action.icon,
    group,
    action,
    canRun: (editor) => action.inEffect?.(editor) || action.command(editor.can().chain()).run(),
    run: action.run,
  }));

const fits = (editor: Editor, item: MenuItem) => item.canRun?.(editor) ?? true;

/** Every item that can run where the caret is, in the order of the groups. */
export function menuItems(editor: Editor): MenuItem[] {
  const all: MenuItem[] = [
    ...commands('text', TEXT_ACTIONS),
    ...commands('lists', LIST_ACTIONS),
    ...commands('insert', BLOCK_ACTIONS),
    ...DOC_PARTS.flatMap((part) => part.slashItems ?? []),
  ];
  const possible = all.filter((item) => fits(editor, item));
  return GROUPS.flatMap((group) => possible.filter((item) => item.group === group.id));
}

/** Takes the `/word` away and runs the item; false, with nothing changed, when it cannot run here. */
export function takeItem(editor: Editor, item: MenuItem, { from, to }: Suggestion): boolean {
  // Asked of the document as it is now: it may have changed since the list was drawn.
  if (!fits(editor, item)) return false;
  // Without this, one undo would take the typing of the word back too, or typing after the choice.
  const separate = () => yUndoPluginKey.getState(editor.state)?.undoManager.stopCapturing();
  separate();
  const without = editor.chain().deleteRange({ from, to });
  if (item.action) {
    // Choosing the type the block has already only takes the word away.
    (item.action.inEffect?.(editor) ? without : item.action.command(without)).run();
    separate();
  } else {
    without.run();
    item.run(editor);
  }
  return true;
}
