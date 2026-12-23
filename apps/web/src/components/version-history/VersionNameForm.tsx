import React, { useId, useState } from 'react';
import { Button } from '../ui/button';
import { VERSION_TEXT } from './versionText';

const MAX_NAME_CHARS = 120;

interface VersionNameFormProps {
  initial: string;
  pending: boolean;
  /** The server's refusal of the last try, if it had one. */
  error: string | null;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}

/** An inline name field for one version. Escape cancels the form and leaves the panel open. */
export const VersionNameForm: React.FC<VersionNameFormProps> = ({ initial, pending, error, onSubmit, onCancel }) => {
  const [name, setName] = useState(initial);
  const [badLength, setBadLength] = useState(false);
  const id = useId();
  const message = badLength ? VERSION_TEXT.nameLength : error;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    const length = [...trimmed].length;
    setBadLength(length < 1 || length > MAX_NAME_CHARS);
    if (length >= 1 && length <= MAX_NAME_CHARS && !pending) onSubmit(trimmed);
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="space-y-2"
    >
      <label htmlFor={id} className="block text-xs font-medium text-foreground">
        Version name
      </label>
      <input
        id={id}
        value={name}
        autoFocus
        autoComplete="off"
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          setName(event.target.value);
          setBadLength(false);
        }}
        aria-invalid={message ? true : undefined}
        aria-describedby={message ? `${id}-error` : undefined}
        className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none"
      />
      {message && (
        <p id={`${id}-error`} role="alert" className="text-xs font-medium text-destructive">
          {message}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          Save
        </Button>
      </div>
    </form>
  );
};
