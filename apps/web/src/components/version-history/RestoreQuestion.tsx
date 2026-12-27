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
      {/* Never `disabled`: a disabled button drops the focus it holds. No `pointer-events-none`
          either, or a click would fall through and take that focus. */}
      <Button
        size="sm"
        aria-disabled={pending}
        className="aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-primary aria-disabled:active:scale-100"
        onClick={() => void (pending || onConfirm())}
      >
        {confirmLabel}
      </Button>
    </div>
  );
};
