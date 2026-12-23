import type { Editor } from '@tiptap/core';
import { Link } from 'lucide-react';
import React, { useState } from 'react';
import { Button } from '../../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../components/ui/popover';
import { linkAddress, openLink } from './linkAddress';
import { ToolbarButton, ToolbarTip } from './ToolbarButton';
import { useReturnToText } from './useReturnToText';

const REFUSED = 'This address cannot be used. Enter a web address, an email address or a phone number.';

interface LinkFormProps {
  editor: Editor;
  /** The address of the link at the selection, or null outside a link. */
  current: string | null;
  done(): void;
}

const LinkForm: React.FC<LinkFormProps> = ({ editor, current, done }) => {
  const [typed, setTyped] = useState(current ?? '');
  const [refused, setRefused] = useState(false);
  const remove = () => {
    editor.chain().extendMarkRange('link').unsetLink().run();
    done();
  };
  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!typed.trim()) return remove();
    const href = linkAddress(typed);
    if (!href) return setRefused(true);
    if (current === null && editor.state.selection.empty) {
      // With nothing selected there is no text to carry the link, so the address is the text.
      editor.commands.insertContent({ type: 'text', text: typed.trim(), marks: [{ type: 'link', attrs: { href } }] });
    } else {
      editor.chain().extendMarkRange('link').setLink({ href }).run();
    }
    done();
  };
  return (
    <form onSubmit={save} noValidate className="flex w-72 max-w-full flex-col gap-2">
      <input
        type="text"
        inputMode="url"
        aria-label="Link address"
        aria-invalid={refused}
        placeholder="Paste or type an address"
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setRefused(false);
        }}
        className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {refused && (
        <p role="alert" className="text-xs text-destructive">
          {REFUSED}
        </p>
      )}
      <div className="flex justify-end gap-1">
        {current !== null && (
          <>
            <Button type="button" variant="ghost" size="sm" onClick={() => openLink(current)}>
              Open
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={remove}>
              Remove
            </Button>
          </>
        )}
        <Button type="submit" size="sm">
          Save
        </Button>
      </div>
    </form>
  );
};

export const LinkControl: React.FC<{ editor: Editor; editable: boolean }> = ({ editor, editable }) => {
  const popover = useReturnToText(editor, editable);
  const active = editor.isActive('link');
  return (
    <PopoverRoot
      open={popover.open}
      onOpenChange={popover.onOpenChange}
      onOpenChangeComplete={popover.onOpenChangeComplete}
    >
      <ToolbarTip label="Link">
        <PopoverTrigger render={<ToolbarButton label="Link" icon={Link} aria-pressed={active} aria-disabled={!editable} />} />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label="Link">
        <LinkForm
          editor={editor}
          current={active ? ((editor.getAttributes('link').href as string | undefined) ?? null) : null}
          done={() => popover.setOpen(false)}
        />
      </PopoverContent>
    </PopoverRoot>
  );
};
