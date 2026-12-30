import type { Editor } from '@tiptap/core';
import { Link2 } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../ui/popover';
import { Tooltip } from '../ui/tooltip';
import { normalizeLinkInput } from './urlPolicy';

const REFUSED_MESSAGE = 'Enter an http, https, mailto, or /path address.';

interface LinkPopoverProps {
  editor: Editor;
  disabled: boolean;
  buttonClassName: string;
}

interface LinkFormProps {
  editor: Editor;
  disabled: boolean;
  initialHref: string | null;
  onClose: () => void;
}

const LinkForm: React.FC<LinkFormProps> = ({ editor, disabled, initialHref, onClose }) => {
  const [value, setValue] = useState(initialHref ?? '');
  const [error, setError] = useState<string | null>(null);

  const removeLink = () => {
    if (disabled || !editor.isEditable) return;
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    onClose();
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    // React bubbles submit through the portal, so a surrounding form would submit too.
    event.stopPropagation();
    if (disabled || !editor.isEditable) return;
    const trimmed = value.trim();
    if (!trimmed) {
      removeLink();
      return;
    }
    const href = normalizeLinkInput(trimmed);
    if (!href) {
      setError(REFUSED_MESSAGE);
      return;
    }
    if (initialHref === null && editor.state.selection.empty) {
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'text',
          text: trimmed,
          marks: [{ type: 'link', attrs: { href } }],
        })
        .run();
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    }
    onClose();
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2">
      <input
        type="text"
        inputMode="url"
        aria-label="Link address"
        aria-invalid={error !== null}
        disabled={disabled}
        placeholder="https://example.com"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          if (error) setError(null);
        }}
        className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
      />
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center justify-end gap-1.5">
        {initialHref !== null && (
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={removeLink}>
            Remove
          </Button>
        )}
        <Button type="submit" size="sm" disabled={disabled}>
          Apply
        </Button>
      </div>
    </form>
  );
};

export const LinkPopover: React.FC<LinkPopoverProps> = ({ editor, disabled, buttonClassName }) => {
  const [open, setOpen] = useState(false);
  const active = editor.isActive('link');
  const currentHref = active ? ((editor.getAttributes('link').href as string | undefined) ?? null) : null;

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  const handleOpenChange = (next: boolean) => {
    if (next && disabled) return;
    setOpen(next);
  };

  return (
    <PopoverRoot open={open && !disabled} onOpenChange={handleOpenChange}>
      <Tooltip content="Link">
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Link"
              aria-pressed={active}
              aria-disabled={disabled}
              className={cn(buttonClassName)}
            >
              <Link2 aria-hidden="true" className="h-4 w-4" />
            </Button>
          }
        />
      </Tooltip>
      <PopoverContent side="bottom" align="start" aria-label="Edit link">
        {open && !disabled && (
          <LinkForm
            editor={editor}
            disabled={disabled}
            initialHref={currentHref}
            onClose={() => {
              setOpen(false);
              editor.view.focus();
            }}
          />
        )}
      </PopoverContent>
    </PopoverRoot>
  );
};
