// The buttons of the toolbar, in the groups and the order they are drawn.
import type { Editor } from '@tiptap/core';
import {
  Bold,
  Code,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Redo2,
  SquareCode,
  Strikethrough,
  TextQuote,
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

export const LIST_ACTIONS: ToolbarAction[] = [
  {
    label: 'Bulleted list',
    icon: List,
    keys: 'Mod+Shift+8',
    isActive: (e) => e.isActive('bulletList'),
    run: (e) => void e.commands.toggleBulletList(),
  },
  {
    label: 'Numbered list',
    icon: ListOrdered,
    keys: 'Mod+Shift+7',
    isActive: (e) => e.isActive('orderedList'),
    run: (e) => void e.commands.toggleOrderedList(),
  },
  {
    label: 'Checklist',
    icon: ListChecks,
    keys: 'Mod+Shift+9',
    isActive: (e) => e.isActive('taskList'),
    run: (e) => void e.commands.toggleTaskList(),
  },
];

export const BLOCK_ACTIONS: ToolbarAction[] = [
  {
    label: 'Quote',
    icon: TextQuote,
    keys: 'Mod+Shift+B',
    isActive: (e) => e.isActive('blockquote'),
    run: (e) => void e.commands.toggleBlockquote(),
  },
  {
    label: 'Code block',
    icon: SquareCode,
    keys: 'Mod+Alt+C',
    isActive: (e) => e.isActive('codeBlock'),
    run: (e) => void e.commands.toggleCodeBlock(),
  },
  { label: 'Divider', icon: Minus, run: (e) => void e.commands.setHorizontalRule() },
];

const APPLE_KEYS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥' };

export function shortcutText(keys: string | undefined): string | undefined {
  if (!keys) return undefined;
  const parts = keys.split('+');
  if (/Mac|iPhone|iPad/.test(navigator.platform)) return parts.map((part) => APPLE_KEYS[part] ?? part).join('');
  return parts.map((part) => (part === 'Mod' ? 'Ctrl' : part)).join('+');
}
