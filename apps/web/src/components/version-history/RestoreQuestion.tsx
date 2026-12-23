import React, { useId } from 'react';
import { Button } from '../ui/button';
import { VERSION_TEXT } from './versionText';

interface RestoreQuestionProps {
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  question?: string;
  confirmLabel?: string;
}

/** The one question before an action that changes a history, in the place of its button. */
export const RestoreQuestion: React.FC<RestoreQuestionProps> = ({
  pending,
  onCancel,
  onConfirm,
  question = VERSION_TEXT.question,
  confirmLabel = 'Restore this version',
}) => {
  const id = useId();
  return (
    <div
      role="group"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="flex flex-wrap items-center justify-end gap-2"
    >
      <p id={id} className="min-w-48 flex-1 text-sm text-foreground">
        {question}
      </p>
      <Button variant="ghost" size="sm" data-focus="cancelRestore" onClick={onCancel}>
        Cancel
      </Button>
      <Button size="sm" disabled={pending} onClick={onConfirm}>
        {confirmLabel}
      </Button>
    </div>
  );
};
