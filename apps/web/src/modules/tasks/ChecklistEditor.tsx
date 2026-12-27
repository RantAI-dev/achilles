import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';

export const CHECKLIST_MAX_ITEMS = 100;
export const CHECKLIST_MAX_STEP_CHARS = 160;
export const ACCEPTANCE_MAX_CHARS = 10_000;

export interface ChecklistRow {
  id: string;
  text: string;
}

let nextRowCounter = 1;

export function createChecklistRow(text = ''): ChecklistRow {
  nextRowCounter += 1;
  return { id: `chk-${nextRowCounter}`, text };
}

export function splitPastedLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function validateChecklistRows(
  rows: readonly ChecklistRow[],
): { ok: true; steps: string[] } | { ok: false; error: string } {
  const steps = rows.map((row) => row.text.trim()).filter((text) => text.length > 0);
  if (steps.length > CHECKLIST_MAX_ITEMS) {
    return { ok: false, error: `Use at most ${CHECKLIST_MAX_ITEMS} checklist steps.` };
  }
  if (steps.some((step) => step.length > CHECKLIST_MAX_STEP_CHARS)) {
    return {
      ok: false,
      error: `Each checklist step must be ${CHECKLIST_MAX_STEP_CHARS} characters or fewer.`,
    };
  }
  return { ok: true, steps };
}

export function validateAcceptance(raw: string): string | null {
  if (raw.length > ACCEPTANCE_MAX_CHARS) {
    return `Acceptance criteria must be ${ACCEPTANCE_MAX_CHARS.toLocaleString()} characters or fewer.`;
  }
  return null;
}

export interface ChecklistEditorProps {
  rows: readonly ChecklistRow[];
  onChange: (next: ChecklistRow[]) => void;
  disabled?: boolean;
  /** Accessible label for the list region. */
  label?: string;
}

/**
 * Row-based checklist editor shared by server and demo create forms:
 * Enter adds a row, Backspace in an empty row removes it, rows move with buttons or Alt+Up/Down,
 * and pasting multiple lines creates multiple rows within API limits (100 rows, 160 chars each).
 */
export const ChecklistEditor: React.FC<ChecklistEditorProps> = ({
  rows,
  onChange,
  disabled = false,
  label = 'Checklist steps',
}) => {
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<string | 'add' | null>(null);
  const [limitNotice, setLimitNotice] = useState('');
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    if (target === 'add') {
      addButtonRef.current?.focus();
      return;
    }
    inputRefs.current.get(target)?.focus();
  }, [rows]);

  const overLengthCount = rows.filter(
    (row) => row.text.trim().length > CHECKLIST_MAX_STEP_CHARS,
  ).length;
  const overLimit = rows.length > CHECKLIST_MAX_ITEMS;

  const updateRow = (id: string, text: string) => {
    setLimitNotice('');
    onChange(rows.map((row) => (row.id === id ? { ...row, text } : row)));
  };

  const insertAfter = (index: number) => {
    if (disabled) return;
    if (rows.length >= CHECKLIST_MAX_ITEMS) {
      const message = `Use at most ${CHECKLIST_MAX_ITEMS} checklist steps.`;
      setLimitNotice(message);
      setAnnouncement(message);
      return;
    }
    setLimitNotice('');
    const added = createChecklistRow('');
    const next = [...rows];
    next.splice(index + 1, 0, added);
    pendingFocusRef.current = added.id;
    onChange(next);
  };

  const removeAt = (index: number) => {
    if (disabled) return;
    setLimitNotice('');
    const next = rows.filter((_, i) => i !== index);
    const focusTarget = next[index - 1]?.id ?? next[index]?.id ?? 'add';
    pendingFocusRef.current = focusTarget;
    onChange(next);
    setAnnouncement('Checklist step removed.');
  };

  const moveRow = (index: number, delta: -1 | 1) => {
    if (disabled) return;
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    const next = [...rows];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    // Keep focus on the moved row so moving to the first or last slot never drops focus to body.
    pendingFocusRef.current = moved.id;
    onChange(next);
    setAnnouncement(`Moved step to position ${target + 1} of ${next.length}.`);
  };

  const handlePaste = (index: number, event: React.ClipboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    const raw = event.clipboardData.getData('text/plain');
    if (!/\r?\n/.test(raw)) return;
    const lines = splitPastedLines(raw);
    if (lines.length <= 1) return;
    event.preventDefault();
    const current = rows[index];
    if (!current) return;

    const currentEmpty = current.text.trim().length === 0;
    const baseCount = currentEmpty ? rows.length - 1 : rows.length;
    const remainingSlots = Math.max(0, CHECKLIST_MAX_ITEMS - baseCount);
    const accepted = lines.slice(0, currentEmpty ? remainingSlots : remainingSlots + 1);
    const truncated = accepted.length < lines.length;

    const next = [...rows];
    let lastFocusedId = current.id;

    if (currentEmpty) {
      if (accepted.length === 0) {
        setLimitNotice(`Use at most ${CHECKLIST_MAX_ITEMS} checklist steps.`);
        return;
      }
      const inserted = accepted.map((line, i) =>
        i === 0 ? { ...current, text: line } : createChecklistRow(line),
      );
      next.splice(index, 1, ...inserted);
      lastFocusedId = inserted[inserted.length - 1]!.id;
    } else {
      const [first, ...rest] = accepted;
      if (first !== undefined) {
        next[index] = {
          ...current,
          text: current.text.endsWith(' ') ? `${current.text}${first}` : `${current.text} ${first}`,
        };
      }
      const inserted = rest.map((line) => createChecklistRow(line));
      if (inserted.length > 0) {
        next.splice(index + 1, 0, ...inserted);
        lastFocusedId = inserted[inserted.length - 1]!.id;
      }
    }

    pendingFocusRef.current = lastFocusedId;
    onChange(next);
    if (truncated) {
      const message = `Use at most ${CHECKLIST_MAX_ITEMS} checklist steps. Extra pasted lines were not added.`;
      setLimitNotice(message);
      setAnnouncement(message);
    } else {
      setLimitNotice('');
      setAnnouncement(`Added ${accepted.length} checklist steps.`);
    }
  };

  const handleKeyDown = (index: number, event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      insertAfter(index);
      return;
    }
    if (event.key === 'Backspace' && rows[index]?.text === '') {
      event.preventDefault();
      removeAt(index);
      return;
    }
    if (event.altKey && event.key === 'ArrowUp') {
      event.preventDefault();
      moveRow(index, -1);
      return;
    }
    if (event.altKey && event.key === 'ArrowDown') {
      event.preventDefault();
      moveRow(index, 1);
    }
  };

  return (
    <div className="space-y-2">
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {rows.length > 0 && (
        <ol aria-label={label} className="space-y-1.5">
          {rows.map((row, index) => {
            const trimmedLen = row.text.trim().length;
            const tooLong = trimmedLen > CHECKLIST_MAX_STEP_CHARS;
            return (
              <li key={row.id} className="space-y-1">
                <div className="flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                  >
                    {index + 1}.
                  </span>
                  <input
                    ref={(node) => {
                      if (node) inputRefs.current.set(row.id, node);
                      else inputRefs.current.delete(row.id);
                    }}
                    type="text"
                    value={row.text}
                    disabled={disabled}
                    aria-label={`Checklist step ${index + 1}`}
                    aria-invalid={tooLong || undefined}
                    placeholder="Add a step (Enter for next)"
                    onChange={(event) => updateRow(row.id, event.target.value)}
                    onKeyDown={(event) => handleKeyDown(index, event)}
                    onPaste={(event) => handlePaste(index, event)}
                    className={cn(
                      'h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:h-11',
                      tooLong ? 'border-destructive' : 'border-border',
                    )}
                  />
                  <button
                    type="button"
                    disabled={disabled || index === 0}
                    aria-label={`Move step ${index + 1} up`}
                    title="Move step up (Alt+Up)"
                    onClick={() => moveRow(index, -1)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40 cursor-pointer max-md:h-11 max-md:w-11"
                  >
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={disabled || index === rows.length - 1}
                    aria-label={`Move step ${index + 1} down`}
                    title="Move step down (Alt+Down)"
                    onClick={() => moveRow(index, 1)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40 cursor-pointer max-md:h-11 max-md:w-11"
                  >
                    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`Remove step ${index + 1}`}
                    title="Remove step"
                    onClick={() => removeAt(index)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40 cursor-pointer max-md:h-11 max-md:w-11"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
                {tooLong && (
                  <p role="alert" className="pl-6 text-xs text-destructive">
                    Step {index + 1} is {trimmedLen} characters; use {CHECKLIST_MAX_STEP_CHARS} or fewer.
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          ref={addButtonRef}
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || rows.length >= CHECKLIST_MAX_ITEMS}
          onClick={() => insertAfter(rows.length - 1)}
          className="h-8 max-md:h-11"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add step
        </Button>
        <span className="text-xs tabular-nums text-muted-foreground">
          {rows.filter((row) => row.text.trim().length > 0).length} / {CHECKLIST_MAX_ITEMS} steps
        </span>
      </div>

      {(limitNotice || overLimit || overLengthCount > 0) && (
        <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-1.5 text-xs text-[var(--ce-text)]">
          {limitNotice ||
            (overLimit
              ? `Use at most ${CHECKLIST_MAX_ITEMS} checklist steps.`
              : `Each checklist step must be ${CHECKLIST_MAX_STEP_CHARS} characters or fewer.`)}
        </p>
      )}
    </div>
  );
};
