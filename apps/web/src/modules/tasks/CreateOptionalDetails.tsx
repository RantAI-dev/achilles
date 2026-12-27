import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { textareaClass } from './registryWork/formStyles';
import {
  ACCEPTANCE_MAX_CHARS,
  ChecklistEditor,
  createChecklistRow,
  type ChecklistRow,
} from './ChecklistEditor';

export interface CreateOptionalDetailsProps {
  /** Resets both disclosures to closed whenever the create dialog reopens. */
  open: boolean;
  acceptance: string;
  onAcceptanceChange: (value: string) => void;
  checklist: readonly ChecklistRow[];
  onChecklistChange: (rows: ChecklistRow[]) => void;
  disabled?: boolean;
}

/**
 * Collapsible Acceptance criteria and Checklist disclosures shared by both create forms.
 * Both start closed and remember nothing between two created items.
 */
export const CreateOptionalDetails: React.FC<CreateOptionalDetailsProps> = ({
  open,
  acceptance,
  onAcceptanceChange,
  checklist,
  onChecklistChange,
  disabled = false,
}) => {
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [checklistOpen, setChecklistOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    setAcceptanceOpen(false);
    setChecklistOpen(false);
  }, [open]);

  const filledSteps = checklist.filter((row) => row.text.trim().length > 0).length;
  const acceptanceTooLong = acceptance.length > ACCEPTANCE_MAX_CHARS;

  const toggleChecklist = () => {
    const next = !checklistOpen;
    setChecklistOpen(next);
    if (next && checklist.length === 0) {
      onChecklistChange([createChecklistRow('')]);
    }
  };

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div>
        <button
          type="button"
          aria-expanded={acceptanceOpen}
          onClick={() => setAcceptanceOpen((value) => !value)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
        >
          {acceptanceOpen ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          )}
          <span>Acceptance criteria</span>
          {acceptance.trim().length > 0 && (
            <span className="text-muted-foreground">(added)</span>
          )}
        </button>
        {acceptanceOpen && (
          <div className="mt-1.5 space-y-1">
            <textarea
              aria-label="Acceptance criteria"
              aria-invalid={acceptanceTooLong || undefined}
              value={acceptance}
              disabled={disabled}
              onChange={(event) => onAcceptanceChange(event.target.value)}
              placeholder="What must be true before completion?"
              rows={3}
              className={textareaClass}
            />
            {acceptanceTooLong && (
              <p role="alert" className="text-xs text-destructive">
                Acceptance criteria must be {ACCEPTANCE_MAX_CHARS.toLocaleString()} characters or
                fewer ({acceptance.length.toLocaleString()} entered).
              </p>
            )}
          </div>
        )}
      </div>

      <div>
        <button
          type="button"
          aria-expanded={checklistOpen}
          onClick={toggleChecklist}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
        >
          {checklistOpen ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          )}
          <span>Checklist</span>
          {filledSteps > 0 && (
            <span className="tabular-nums text-muted-foreground">({filledSteps})</span>
          )}
        </button>
        {checklistOpen && (
          <div className="mt-1.5">
            <ChecklistEditor
              rows={checklist}
              onChange={onChecklistChange}
              disabled={disabled}
            />
          </div>
        )}
      </div>
    </div>
  );
};
