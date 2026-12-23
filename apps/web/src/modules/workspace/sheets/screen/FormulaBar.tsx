/** The name of the selected cells on the left, the content of the active one on the right. */
import { useState, type KeyboardEvent } from 'react';
import { cn } from '../../../../lib/cn';
import { anchorOf } from '../grid/selection';
import { contentOf, FORMULAS_UNAVAILABLE, ofComposition } from './cellContent';
import { selectionName } from './cellNames';
import type { Controller } from './controller';
import { goTo } from './goTo';
import { UndoButtons } from './UndoButtons';

const FIELD = 'rounded-md border border-border bg-card px-2 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

export function FormulaBar({ controller }: { controller: Controller }) {
  const { editing, readOnly } = controller;
  const view = controller.view();
  const selection = controller.selection();
  const active = anchorOf(view.merges, selection.active);
  const content = editing.edit ? editing.edit.text : contentOf(controller.workbook!.model, view, active.row, active.col, controller.text);

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (ofComposition(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      editing.cancel();
      controller.grid?.focus();
      return;
    }
    if (!editing.edit) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.altKey) {
        const { value, selectionStart: from, selectionEnd: to } = event.currentTarget;
        editing.setText(`${value.slice(0, from)}\n${value.slice(to)}`, from + 1);
        editing.edit.moveCaret = from + 1;
      } else if (editing.commitAndMove(event.shiftKey ? 'up' : 'down')) controller.grid?.focus();
    } else if (event.key === 'Tab') {
      // Not held back: with a reason on screen, focus moves on and the edit stays.
      editing.commitAndMove(event.shiftKey ? 'left' : 'right');
    }
  };

  return (
    <div className="flex items-start gap-2 border-b border-border px-2 py-1">
      {!readOnly && <UndoButtons controller={controller} />}
      <NameBox controller={controller} name={selectionName(view, selection)} />
      <textarea
        aria-label="Cell content"
        className={cn(FIELD, 'min-w-0 flex-1 resize-none font-mono')}
        rows={1}
        spellCheck={false}
        readOnly={readOnly}
        value={content ?? ''}
        placeholder={content === null ? FORMULAS_UNAVAILABLE : undefined}
        onFocus={() => {
          if (editing.edit) editing.setFrom('bar');
          else editing.start(selection.active, null, 'bar');
        }}
        onChange={(event) => {
          const { value, selectionStart } = event.currentTarget;
          if (!editing.edit) editing.start(selection.active, value, 'bar');
          else editing.setText(value, selectionStart);
        }}
        onKeyDown={keyDown}
      />
    </div>
  );
}

function NameBox({ controller, name }: { controller: Controller; name: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const leave = () => {
    setDraft(null);
    setProblem(null);
  };
  return (
    <div className="relative w-28 shrink-0">
      <input
        aria-label="Cell or area"
        aria-invalid={problem !== null}
        className={cn(FIELD, 'w-full', problem && 'border-destructive')}
        value={draft ?? name}
        spellCheck={false}
        autoComplete="off"
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setProblem(null);
        }}
        onBlur={leave}
        onKeyDown={(event) => {
          if (ofComposition(event)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            leave();
            controller.grid?.focus();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            const refused = goTo(controller, draft ?? name);
            if (refused) setProblem(refused);
            else leave();
          }
        }}
      />
      {problem && (
        <span role="alert" className="absolute left-0 top-full z-20 mt-1 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs text-destructive shadow-md">
          {problem}
        </span>
      )}
    </div>
  );
}
