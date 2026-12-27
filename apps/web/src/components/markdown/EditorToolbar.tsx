// Compact formatting toolbar sitting inside the top edge of MarkdownEditor.
// Single tab stop with arrow-key navigation; wraps across rows with group spacing so every
// 32 px (desktop) / 44 px (phone) button stays visible from 320 px up without clipping.
import type { Editor } from '@tiptap/core';
import {
  Bold,
  Code,
  GitBranch,
  Heading,
  Image as ImageIcon,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  SquareCode,
  Strikethrough,
  Table as TableIcon,
  type LucideIcon,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';
import { LinkPopover } from './LinkPopover';

const TOOLBAR_BUTTON_CLASS =
  'h-11 w-11 sm:h-8 sm:w-8 shrink-0 rounded-md text-fg-2 hover:bg-hover hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground aria-disabled:cursor-default aria-disabled:opacity-40';

interface ToolbarAction {
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  isActive: (editor: Editor) => boolean;
  run: (editor: Editor) => void;
}

const APPLE_KEYS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥' };

function formatShortcut(keys: string | undefined): string | undefined {
  if (!keys) return undefined;
  const parts = keys.split('+');
  const isApple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  if (isApple) return parts.map((p) => APPLE_KEYS[p] ?? p).join('');
  return parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)).join('+');
}

const MARK_ACTIONS: readonly ToolbarAction[] = [
  {
    label: 'Bold',
    icon: Bold,
    shortcut: 'Mod+B',
    isActive: (e) => e.isActive('bold'),
    run: (e) => void e.chain().focus().toggleBold().run(),
  },
  {
    label: 'Italic',
    icon: Italic,
    shortcut: 'Mod+I',
    isActive: (e) => e.isActive('italic'),
    run: (e) => void e.chain().focus().toggleItalic().run(),
  },
  {
    label: 'Strikethrough',
    icon: Strikethrough,
    shortcut: 'Mod+Shift+S',
    isActive: (e) => e.isActive('strike'),
    run: (e) => void e.chain().focus().toggleStrike().run(),
  },
  {
    label: 'Inline code',
    icon: Code,
    shortcut: 'Mod+E',
    isActive: (e) => e.isActive('code'),
    run: (e) => void e.chain().focus().toggleCode().run(),
  },
];

const HEADING_ACTION: ToolbarAction = {
  label: 'Heading',
  icon: Heading,
  shortcut: 'Mod+Alt+2',
  isActive: (e) => e.isActive('heading'),
  run: (e) => {
    if (e.isActive('heading')) {
      void e.chain().focus().setParagraph().run();
    } else {
      void e.chain().focus().setHeading({ level: 2 }).run();
    }
  },
};

const LIST_ACTIONS: readonly ToolbarAction[] = [
  {
    label: 'Bullet list',
    icon: List,
    shortcut: 'Mod+Shift+8',
    isActive: (e) => e.isActive('bulletList'),
    run: (e) => void e.chain().focus().toggleBulletList().run(),
  },
  {
    label: 'Numbered list',
    icon: ListOrdered,
    shortcut: 'Mod+Shift+7',
    isActive: (e) => e.isActive('orderedList'),
    run: (e) => void e.chain().focus().toggleOrderedList().run(),
  },
  {
    label: 'Task list',
    icon: ListChecks,
    shortcut: 'Mod+Shift+9',
    isActive: (e) => e.isActive('taskList'),
    run: (e) => void e.chain().focus().toggleTaskList().run(),
  },
];

const BLOCK_ACTIONS: readonly ToolbarAction[] = [
  {
    label: 'Quote',
    icon: Quote,
    shortcut: 'Mod+Shift+B',
    isActive: (e) => e.isActive('blockquote'),
    run: (e) => void e.chain().focus().toggleBlockquote().run(),
  },
  {
    label: 'Code block',
    icon: SquareCode,
    shortcut: 'Mod+Alt+C',
    isActive: (e) => e.isActive('codeBlock') && e.getAttributes('codeBlock').language !== 'mermaid',
    run: (e) => void e.chain().focus().toggleCodeBlock().run(),
  },
  {
    label: 'Diagram',
    icon: GitBranch,
    isActive: (e) => e.isActive('codeBlock', { language: 'mermaid' }),
    run: (e) => {
      if (e.isActive('codeBlock', { language: 'mermaid' })) {
        void e.chain().focus().toggleCodeBlock().run();
      } else {
        void e
          .chain()
          .focus()
          .insertContent({
            type: 'codeBlock',
            attrs: { language: 'mermaid' },
            content: [{ type: 'text', text: 'flowchart TD\n  A[Start] --> B[End]' }],
          })
          .run();
      }
    },
  },
  {
    label: 'Table',
    icon: TableIcon,
    isActive: (e) => e.isActive('table'),
    run: (e) => {
      if (!e.isActive('table')) {
        void e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
      }
    },
  },
];

const NAV_STEPS: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (i, n) => (i + 1) % n,
  ArrowLeft: (i, n) => (i - 1 + n) % n,
  Home: () => 0,
  End: (_, n) => n - 1,
};

interface EditorToolbarProps {
  editor: Editor;
  disabled: boolean;
  showImageButton: boolean;
  onPickImages?: () => void;
}

export const EditorToolbar: React.FC<EditorToolbarProps> = ({
  editor,
  disabled,
  showImageButton,
  onPickImages,
}) => {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeButtonRef = useRef<HTMLButtonElement | null>(null);

  const getButtons = useCallback(
    () => Array.from(toolbarRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []),
    [],
  );

  const syncTabIndexes = useCallback(() => {
    const all = getButtons();
    if (!activeButtonRef.current || !all.includes(activeButtonRef.current)) {
      activeButtonRef.current = all[0] ?? null;
    }
    for (const btn of all) {
      const target = btn === activeButtonRef.current ? 0 : -1;
      if (btn.tabIndex !== target) btn.tabIndex = target;
    }
  }, [getButtons]);

  useLayoutEffect(() => {
    syncTabIndexes();
  }, [syncTabIndexes, showImageButton]);

  useEffect(() => {
    editor.on('transaction', redraw);
    return () => {
      editor.off('transaction', redraw);
    };
  }, [editor]);

  const handleFocus = (event: React.FocusEvent) => {
    const target = event.target as HTMLButtonElement;
    if (!getButtons().includes(target)) return;
    activeButtonRef.current = target;
    syncTabIndexes();
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const all = getButtons();
    const index = all.indexOf(event.target as HTMLButtonElement);
    const next = NAV_STEPS[event.key];
    if (index < 0 || !next) return;
    event.preventDefault();
    const target = all[next(index, all.length)];
    activeButtonRef.current = target;
    syncTabIndexes();
    target.focus();
  };

  const renderAction = (action: ToolbarAction) => {
    const Icon = action.icon;
    const pressed = action.isActive(editor);
    return (
      <Tooltip key={action.label} content={action.label} shortcut={formatShortcut(action.shortcut)}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={action.label}
          aria-pressed={pressed}
          aria-disabled={disabled}
          className={TOOLBAR_BUTTON_CLASS}
          onClick={() => {
            if (!disabled) action.run(editor);
          }}
        >
          <Icon aria-hidden="true" className="h-4 w-4" />
        </Button>
      </Tooltip>
    );
  };

  const inTable = editor.isActive('table');

  return (
    <div>
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="Formatting"
        onFocus={handleFocus}
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => {
          // Keep the text selection intact when pressing toolbar buttons.
          if (toolbarRef.current?.contains(event.target as globalThis.Node)) {
            event.preventDefault();
          }
        }}
        className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border bg-muted/30 px-1.5 py-1"
      >
        <div role="group" aria-label="Text styles" className="flex items-center gap-0.5">
          {MARK_ACTIONS.map(renderAction)}
        </div>
        <div role="group" aria-label="Headings" className="flex items-center gap-0.5">
          {renderAction(HEADING_ACTION)}
        </div>
        <div role="group" aria-label="Lists" className="flex items-center gap-0.5">
          {LIST_ACTIONS.map(renderAction)}
        </div>
        <div role="group" aria-label="Quote and link" className="flex items-center gap-0.5">
          {renderAction(BLOCK_ACTIONS[0])}
          <LinkPopover editor={editor} disabled={disabled} buttonClassName={TOOLBAR_BUTTON_CLASS} />
        </div>
        <div role="group" aria-label="Blocks and media" className="flex items-center gap-0.5">
          {BLOCK_ACTIONS.slice(1).map(renderAction)}
          {showImageButton && (
            <Tooltip content="Image">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Image"
                aria-pressed={false}
                aria-disabled={disabled}
                className={TOOLBAR_BUTTON_CLASS}
                onClick={() => {
                  if (!disabled) onPickImages?.();
                }}
              >
                <ImageIcon aria-hidden="true" className="h-4 w-4" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {inTable && !disabled && (
        <div
          role="group"
          aria-label="Table controls"
          onMouseDown={(event) => event.preventDefault()}
          className="flex flex-wrap items-center gap-1 border-b border-border bg-muted/20 px-2 py-1 text-xs"
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-fg-2 hover:text-foreground"
            onClick={() => void editor.chain().focus().addRowAfter().run()}
          >
            Add row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-fg-2 hover:text-foreground"
            onClick={() => void editor.chain().focus().deleteRow().run()}
          >
            Remove row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-fg-2 hover:text-foreground"
            onClick={() => void editor.chain().focus().addColumnAfter().run()}
          >
            Add column
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-fg-2 hover:text-foreground"
            onClick={() => void editor.chain().focus().deleteColumn().run()}
          >
            Remove column
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-destructive hover:text-destructive"
            onClick={() => void editor.chain().focus().deleteTable().run()}
          >
            Delete table
          </Button>
        </div>
      )}
    </div>
  );
};
