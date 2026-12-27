// Shared reading/editing Markdown description section for both server and demo work item panels.
import React, { useEffect, useRef } from 'react';
import { MarkdownView } from '../../../components/markdown/MarkdownView';
import type { MarkdownImages } from '../../../components/markdown/types';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { Section } from '../taskDetailParts';
import { DescriptionCharNotice, WorkMarkdownEditor } from './WorkMarkdownEditor';

export const MAX_DESCRIPTION_LENGTH = 20_000;

const INTERACTIVE_SELECTOR = 'a, button, [role="checkbox"], input, summary, [data-no-edit]';

export interface WorkDescriptionFieldProps {
  /** Stable work item id; passed as key to MarkdownEditor so text and uploads never move between items. */
  itemId: string;
  savedValue: string;
  draftValue: string;
  editing: boolean;
  readOnly: boolean;
  saving?: boolean;
  /** The caller keeps what is typed during a save as an unsaved edit, so the editor stays usable. */
  typeWhileSaving?: boolean;
  uploading: boolean;
  images: MarkdownImages;
  /** When true, renders inline Save and Cancel buttons (used when the panel has no form Save button). */
  showActions: boolean;
  error?: string;
  onStartEdit: () => void;
  onChange: (value: string) => void;
  onSave?: () => void;
  onCancel: () => void;
  onBusyChange: (busy: boolean) => void;
}

export const WorkDescriptionField: React.FC<WorkDescriptionFieldProps> = ({
  itemId,
  savedValue,
  draftValue,
  editing,
  readOnly,
  saving = false,
  typeWhileSaving = false,
  uploading,
  images,
  showActions,
  error,
  onStartEdit,
  onChange,
  onSave,
  onCancel,
  onBusyChange,
}) => {
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const prevStateRef = useRef({ itemId, editing });

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { itemId, editing };
    // Return focus to the Edit button when closing edit mode on the same item.
    if (prev.itemId === itemId && prev.editing && !editing && !readOnly) {
      editButtonRef.current?.focus();
    }
  }, [itemId, editing, readOnly]);

  const handleReadingClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(INTERACTIVE_SELECTOR)) return;
    const selected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (selected && selected.length > 0) return;
    onStartEdit();
  };

  const overLimit = draftValue.length > MAX_DESCRIPTION_LENGTH;

  const aside = readOnly ? undefined : editing ? (
    !showActions ? (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={saving}
        onClick={onCancel}
        className="h-7 px-2 text-xs max-md:h-11"
      >
        Cancel
      </Button>
    ) : undefined
  ) : (
    <Button
      ref={editButtonRef}
      type="button"
      variant="ghost"
      size="sm"
      onClick={onStartEdit}
      className="h-7 px-2 text-xs max-md:h-11"
    >
      Edit
    </Button>
  );

  return (
    <Section title="Description" aside={aside}>
      {editing && !readOnly ? (
        <div className="space-y-2">
          <WorkMarkdownEditor
            key={itemId}
            value={draftValue}
            onChange={onChange}
            ariaLabel="Description"
            placeholder="Add a description…"
            disabled={saving && !typeWhileSaving}
            images={images}
            maxLength={MAX_DESCRIPTION_LENGTH}
            minRows={4}
            autoFocus
            onBusyChange={onBusyChange}
          />
          <DescriptionCharNotice length={draftValue.length} maxLength={MAX_DESCRIPTION_LENGTH} />
          {uploading && (
            <p role="status" className="text-xs text-fg-2">
              Uploading image… Saving is available once uploads finish.
            </p>
          )}
          {error && (
            <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
              {error}
            </p>
          )}
          {showActions && (
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={onCancel}
                className="h-8 max-md:h-11"
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving || uploading || overLimit}
                onClick={onSave}
                className="h-8 max-md:h-11"
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div
          data-description-reading=""
          onClick={handleReadingClick}
          className={cn(
            'min-h-10 rounded-md py-1 transition-colors',
            !readOnly && 'cursor-text hover:bg-muted/35',
          )}
        >
          <MarkdownView
            source={savedValue}
            images={images}
            emptyText={readOnly ? 'No description.' : 'Add a description…'}
          />
        </div>
      )}
    </Section>
  );
};
