import { isExplorer } from '../validation';
import React, { useEffect, useState } from 'react';
import { Check, Copy, Plus, Trash2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { cn } from '../../../../lib/cn';
import { inputClass, textareaClass } from '../../registryWork/formStyles';
import type { Clause, Criteria, Explorer, Field, QueryContext, QueryRow } from '../contract';
import { formatQuery, parseQuery } from '../engine';
import {
  cloneExplorer,
  fieldOptions,
  validateClause,
} from './queryModel';
import { RuleGroupEditor } from './RuleGroupEditor';

type Mode = 'basic' | 'query';

const QUERY_EXAMPLES = [
  'priority IN (high, urgent) AND due <= endOfWeek()',
  'assignee = currentUser() AND status != done',
  'team IS EMPTY AND label IN (web, ui)',
  'due < today() ORDER BY priority DESC',
];

interface QueryTextError {
  error: string;
  position?: number;
}

// Convert multi-value equality to the editor's list operator without losing any values.
function listOperators(group: Clause): Clause {
  return { ...group, children: group.children.map(child => {
    if (child.kind !== 'rule') return listOperators(child);
    if (child.values.length > 1 && (child.op === '=' || child.op === '!=')) {
      return { ...child, op: child.op === '=' ? 'IN' : 'NOT IN' };
    }
    return child;
  }) };
}

type ReadResult = { ok: true; value: Criteria } | { ok: false; error: string; position?: number };

function readQuery(text: string, context: QueryContext): ReadResult {
  const parsed = parseQuery(text);
  if (!parsed.ok) return parsed;
  const value = { ...parsed.value, where: listOperators(parsed.value.where) };
  // The parser does not know the type of a custom field, so check its values here.
  const problem = validateClause(value.where, context);
  if (problem) return { ok: false, error: problem };
  return isExplorer({ ...value, groups: [] })
    ? { ok: true, value }
    : { ok: false, error: 'Check the number of rules, field names and operator values.' };
}

export interface AdvancedQueryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode: Mode;
  value: Explorer;
  context: QueryContext;
  rows: QueryRow[];
  loading?: boolean;
  onApply: (value: Explorer) => void;
}

export const AdvancedQueryDialog: React.FC<AdvancedQueryDialogProps> = ({
  open,
  onOpenChange,
  initialMode,
  value,
  context,
  rows,
  loading,
  onApply,
}) => {
  const [draft, setDraft] = useState<Explorer>(() => cloneExplorer(value));
  const [mode, setMode] = useState<Mode>(initialMode);
  const [queryText, setQueryText] = useState('');
  const [queryError, setQueryError] = useState<QueryTextError | null>(null);
  const [formError, setFormError] = useState('');
  const [copied, setCopied] = useState(false);

  const formatDraft = (explorer: Explorer): string | QueryTextError => {
    try {
      return formatQuery({ where: explorer.where, order: explorer.order });
    } catch {
      return { error: 'Could not format the current rules as query text.' };
    }
  };

  useEffect(() => {
    if (!open) return;
    setDraft(cloneExplorer(value));
    setMode(initialMode);
    setFormError('');
    setCopied(false);
    if (initialMode === 'query') {
      const formatted = formatDraft(value);
      if (typeof formatted === 'string') {
        setQueryText(formatted);
        setQueryError(null);
      } else {
        setQueryText('');
        setQueryError(formatted);
      }
    } else {
      setQueryText('');
      setQueryError(null);
    }
    // Only reset when the dialog opens; edits are never overwritten by a parent rerender.
  }, [open, initialMode]);

  const switchMode = (next: Mode) => {
    if (next === mode) return;
    setFormError('');
    if (next === 'query') {
      const formatted = formatDraft(draft);
      if (typeof formatted === 'string') {
        setQueryText(formatted);
        setQueryError(null);
        setMode('query');
      } else {
        setFormError(formatted.error);
      }
      return;
    }
    const parsed = readQuery(queryText, context);
    if (!parsed.ok) {
      setQueryError({ error: parsed.error, position: parsed.position });
      return;
    }
    setDraft((previous) => ({
      ...previous,
      where: parsed.value.where,
      order: parsed.value.order,
    }));
    setQueryError(null);
    setMode('basic');
  };

  const apply = () => {
    if (mode === 'query') {
      const parsed = readQuery(queryText, context);
      if (!parsed.ok) {
        setQueryError({ error: parsed.error, position: parsed.position });
        return;
      }
      onApply({ ...draft, where: parsed.value.where, order: parsed.value.order });
      onOpenChange(false);
      return;
    }
    const problem = validateClause(draft.where, context);
    if (problem) {
      setFormError(problem);
      return;
    }
    if (!isExplorer(draft)) {
      setFormError('Check for duplicate sort fields, long values or too many nested rules.');
      return;
    }
    onApply(cloneExplorer(draft));
    onOpenChange(false);
  };

  const clearDraft = () => {
    setDraft((previous) => ({
      ...previous,
      where: { kind: 'all', children: [] },
      order: [],
    }));
    setQueryText('');
    setQueryError(null);
    setFormError('');
    setCopied(false);
  };

  const setOrder = (index: number, patch: Partial<Explorer['order'][number]>) => {
    setDraft((previous) => {
      const original = previous.order[index];
      return { ...previous, order: previous.order.map((entry, at) => {
        if (at === index) return { ...entry, ...patch };
        // Swap fields when a user picks a column already used in a different sort slot.
        return entry.field === patch.field ? { ...entry, field: original.field } : entry;
      }) };
    });
  };

  const addSort = () => {
    setDraft((previous) =>
      previous.order.length >= 3
        ? previous
        : { ...previous, order: [...previous.order, {
          field: (['due', 'priority', 'key'] as const).find(key => !previous.order.some(o => o.field === key))!,
          direction: 'asc',
        }] },
    );
  };

  const removeSort = (index: number) => {
    setDraft((previous) => ({
      ...previous,
      order: previous.order.filter((_, at) => at !== index),
    }));
  };

  const copyQuery = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(queryText);
        setCopied(true);
      }
    } catch {
      setCopied(false);
    }
  };

  const fields = fieldOptions(context);
  const error = mode === 'query' ? queryError : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Advanced search"
        description="Build rules or edit query text directly. Nothing changes until you apply."
        className="max-w-3xl overflow-hidden p-0"
      >
        <div
          className="max-h-[74vh] space-y-4 overflow-y-auto p-5 max-md:max-h-[70dvh]"
          aria-busy={loading || undefined}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Filter mode"
              className="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-muted/60 p-0.5"
            >
              {(
                [
                  { value: 'basic', label: 'Basic rules' },
                  { value: 'query', label: 'Query text' },
                ] as const
              ).map((option) => {
                const active = mode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => switchMode(option.value)}
                    className={cn(
                      'h-full inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.98] cursor-pointer',
                      active
                        ? 'bg-background text-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {loading && (
              <span role="status" className="inline-flex items-center gap-1.5 text-xs text-fg-3">
                <span
                  className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
                  aria-hidden="true"
                />
                Loading choices…
              </span>
            )}
          </div>

          {mode === 'basic' ? (
            <>
              <section aria-label="Rules" className="space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="text-xs font-semibold text-foreground">Rules</h2>
                  <p className="text-[11px] text-fg-3">Combine rules with All or Any; Not flips a group.</p>
                </div>
                <RuleGroupEditor
                  clause={draft.where}
                  context={context}
                  rows={rows}
                  loading={loading}
                  onChange={(where) => setDraft((previous) => ({ ...previous, where }))}
                />
              </section>

              <section aria-label="Sort" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-xs font-semibold text-foreground">Sort</h2>
                    <p className="text-[11px] text-fg-3">Add up to 3 fields in order.</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addSort}
                    disabled={draft.order.length >= 3}
                    className="max-md:h-11"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Add sort
                  </Button>
                </div>
                {draft.order.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-fg-3">
                    Results keep the list&apos;s default order.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {draft.order.map((entry, index) => (
                      <div
                        key={`sort-${index}`}
                        className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-background p-2.5 sm:grid-cols-[minmax(0,1fr)_140px_auto]"
                      >
                        <select
                          aria-label={`Sort field ${index + 1}`}
                          value={entry.field}
                          onChange={(event) =>
                            setOrder(index, { field: event.target.value as Field })
                          }
                          className={cn(inputClass, 'text-xs')}
                        >
                          {fields.map((option) => (
                            <option key={option.field} value={option.field}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label={`Sort direction ${index + 1}`}
                          value={entry.direction}
                          onChange={(event) =>
                            setOrder(index, {
                              direction: event.target.value === 'desc' ? 'desc' : 'asc',
                            })
                          }
                          className={cn(inputClass, 'text-xs')}
                        >
                          <option value="asc">Ascending</option>
                          <option value="desc">Descending</option>
                        </select>
                        <Button
                          type="button"
                          variant="ghost"
                          size="iconSm"
                          aria-label={`Remove sort ${index + 1}`}
                          onClick={() => removeSort(index)}
                          className="justify-self-end text-fg-3 max-md:h-11 max-md:w-11"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : (
            <div className="space-y-3">
              <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                <span>Query text</span>
                <textarea
                  aria-label="Query text"
                  value={queryText}
                  onChange={(event) => {
                    setQueryText(event.target.value);
                    setQueryError(null);
                    setCopied(false);
                  }}
                  spellCheck={false}
                  rows={5}
                  placeholder="team = 'Growth team' AND status != done"
                  className={cn(textareaClass, 'font-mono text-xs')}
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Copy query"
                  onClick={() => void copyQuery()}
                  className="max-md:h-11"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copied ? 'Copied' : 'Copy'}
                </Button>
                <span className="text-[11px] text-fg-3">
                  Use field names, operators, AND/OR/NOT and ORDER BY.
                </span>
              </div>
              <section aria-label="Examples" className="space-y-1.5">
                <h2 className="text-xs font-semibold text-foreground">Examples</h2>
                <div className="flex flex-col gap-1">
                  {QUERY_EXAMPLES.map((example, index) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => {
                        setQueryText(example);
                        setQueryError(null);
                        setCopied(false);
                      }}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-left font-mono text-[11px] leading-relaxed text-fg-2 transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:min-h-11"
                    >
                      <span className="sr-only">Use example {index + 1}: </span>
                      {example}
                    </button>
                  ))}
                </div>
              </section>
            </div>
          )}

          {formError && (
            <p
              role="alert"
              className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {formError}
            </p>
          )}
          {error && (
            <p
              role="alert"
              className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {error.error}
              {error.position !== undefined ? ` (position ${error.position})` : ''}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-5 py-3 max-sm:gap-1 max-sm:px-2 max-sm:[&>button]:px-2 max-sm:[&>button]:text-xs">
          <Button
            type="button"
            variant="ghost"
            onClick={clearDraft}
            className="max-md:h-11"
          >
            Clear criteria
          </Button>
          <span className="flex-1" />
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="max-md:h-11"
          >
            Cancel
          </Button>
          <Button type="button" onClick={apply} className="max-md:h-11">
            Apply filters
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
