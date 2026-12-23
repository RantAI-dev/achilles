// The buttons of the toolbar, in the groups and the order they are drawn.
import type { ChainedCommands, Editor } from '@tiptap/core';
import {
  Bold,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Redo2,
  SquareCode,
  Strikethrough,
  TextQuote,
  Type,
  Underline,
  Undo2,
  type LucideIcon,
} from 'lucide-react';

export interface ToolbarAction {
  label: string;
  icon: LucideIcon;
  /** As `Mod+Shift+S`. */
  keys?: string;
  /** Set for a button that shows a state. */
  isActive?(editor: Editor): boolean;
  /** Set for a button that has nothing to do at times. */
  isPossible?(editor: Editor): boolean;
  run(editor: Editor): void;
}

/** A command on the block. The `/` menu puts it on the chain that takes its word away. */
export interface BlockCommand extends ToolbarAction {
  command(chain: ChainedCommands): ChainedCommands;
}

const onBlock = (action: Omit<BlockCommand, 'run'>): BlockCommand => ({
  ...action,
  run: (editor) => void action.command(editor.chain()).run(),
});

export const HISTORY_ACTIONS: ToolbarAction[] = [
  { label: 'Undo', icon: Undo2, keys: 'Mod+Z', isPossible: (e) => e.can().undo(), run: (e) => void e.commands.undo() },
  {
    label: 'Redo',
    icon: Redo2,
    keys: 'Mod+Shift+Z',
    isPossible: (e) => e.can().redo(),
    run: (e) => void e.commands.redo(),
  },
];

const mark = (
  name: string,
  label: string,
  icon: LucideIcon,
  keys: string,
): ToolbarAction => ({
  label,
  icon,
  keys,
  isActive: (editor) => editor.isActive(name),
  run: (editor) => void editor.commands.toggleMark(name),
});

export const MARK_ACTIONS: ToolbarAction[] = [
  mark('bold', 'Bold', Bold, 'Mod+B'),
  mark('italic', 'Italic', Italic, 'Mod+I'),
  mark('underline', 'Underline', Underline, 'Mod+U'),
  mark('strike', 'Strikethrough', Strikethrough, 'Mod+Shift+S'),
  mark('code', 'Code', Code, 'Mod+E'),
];

export const TEXT_ACTIONS: BlockCommand[] = [
  // A block that is of the type already is left alone: set again, it would be lifted out of its list
  // or quote, which choosing the checked row of the toolbar's menu does not do either.
  onBlock({
    label: 'Text',
    icon: Type,
    keys: 'Mod+Alt+0',
    command: (chain) => chain.command(({ editor, commands }) => editor.isActive('paragraph') || commands.setParagraph()),
  }),
  ...([Heading1, Heading2, Heading3] as const).map((icon, index) => {
    const level = (index + 1) as 1 | 2 | 3;
    return onBlock({
      label: `Heading ${level}`,
      icon,
      keys: `Mod+Alt+${level}`,
      command: (chain) =>
        chain.command(({ editor, commands }) => editor.isActive('heading', { level }) || commands.setHeading({ level })),
    });
  }),
];

export const LIST_ACTIONS: BlockCommand[] = [
  onBlock({
    label: 'Bulleted list',
    icon: List,
    keys: 'Mod+Shift+8',
    isActive: (e) => e.isActive('bulletList'),
    command: (chain) => chain.toggleBulletList(),
  }),
  onBlock({
    label: 'Numbered list',
    icon: ListOrdered,
    keys: 'Mod+Shift+7',
    isActive: (e) => e.isActive('orderedList'),
    command: (chain) => chain.toggleOrderedList(),
  }),
  onBlock({
    label: 'Checklist',
    icon: ListChecks,
    keys: 'Mod+Shift+9',
    isActive: (e) => e.isActive('taskList'),
    command: (chain) => chain.toggleTaskList(),
  }),
];

export const BLOCK_ACTIONS: BlockCommand[] = [
  onBlock({
    label: 'Quote',
    icon: TextQuote,
    keys: 'Mod+Shift+B',
    isActive: (e) => e.isActive('blockquote'),
    command: (chain) => chain.toggleBlockquote(),
  }),
  onBlock({
    label: 'Code block',
    icon: SquareCode,
    keys: 'Mod+Alt+C',
    isActive: (e) => e.isActive('codeBlock'),
    command: (chain) => chain.toggleCodeBlock(),
  }),
  onBlock({ label: 'Divider', icon: Minus, command: (chain) => chain.setHorizontalRule() }),
];

const APPLE_KEYS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥' };

export function shortcutText(keys: string | undefined): string | undefined {
  if (!keys) return undefined;
  const parts = keys.split('+');
  if (/Mac|iPhone|iPad/.test(navigator.platform)) return parts.map((part) => APPLE_KEYS[part] ?? part).join('');
  return parts.map((part) => (part === 'Mod' ? 'Ctrl' : part)).join('+');
}
