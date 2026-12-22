import React from 'react';
import { Ban, Plus, Trash2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { SegmentedControl } from '../../../../components/ui/SegmentedControl';
import { cn } from '../../../../lib/cn';
import type { Clause, QueryContext, QueryRow, Rule } from '../contract';
import { RuleRow } from './RuleRow';

const MAX_DEPTH = 4;

const newRule = (): Rule => ({ kind: 'rule', field: 'status', op: '=', values: [] });

export interface RuleGroupEditorProps {
  clause: Clause;
  context: QueryContext;
  rows: QueryRow[];
  loading?: boolean;
  depth?: number;
  onChange: (clause: Clause) => void;
  onRemove?: () => void;
}

export const RuleGroupEditor: React.FC<RuleGroupEditorProps> = ({
  clause,
  context,
  rows,
  loading,
  depth = 0,
  onChange,
  onRemove,
}) => {
  const setChild = (index: number, child: Clause['children'][number]) => {
    onChange({
      ...clause,
      children: clause.children.map((current, at) => (at === index ? child : current)),
    });
  };
  const removeChild = (index: number) => {
    onChange({ ...clause, children: clause.children.filter((_, at) => at !== index) });
  };
  const addCondition = () => {
    onChange({ ...clause, children: [...clause.children, newRule()] });
  };
  const addGroup = () => {
    onChange({ ...clause, children: [...clause.children, { kind: 'all', children: [] }] });
  };
  const toggleNegate = () => {
    onChange({ ...clause, not: clause.not ? undefined : true });
  };

  return (
    <div
      role="group"
      aria-label={clause.not ? 'Negated rule group' : 'Rule group'}
      className={cn(
        'space-y-2',
        depth > 0 && 'rounded-lg border border-border bg-muted/25 p-2.5',
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <SegmentedControl
          ariaLabel="Match"
          size="sm"
          value={clause.kind}
          onValueChange={(next) => onChange({ ...clause, kind: next as Clause['kind'] })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'any', label: 'Any' },
          ]}
        />
        <button
          type="button"
          aria-label="Negate group"
          aria-pressed={!!clause.not}
          onClick={toggleNegate}
          className={cn(
            'inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.97] cursor-pointer max-md:h-11',
            clause.not
              ? 'border-primary/45 bg-primary/10 text-primary'
              : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
          )}
        >
          <Ban className="h-3.5 w-3.5" aria-hidden="true" />
          Not
        </button>
        {onRemove && (
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            aria-label="Remove group"
            onClick={onRemove}
            className="text-fg-3 max-md:h-11 max-md:w-11"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
        <span className="flex-1" />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={addCondition}
          className="max-md:h-11"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add condition
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={addGroup}
          disabled={depth >= MAX_DEPTH}
          className="max-md:h-11"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add group
        </Button>
      </div>

      {clause.children.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-2.5 text-xs text-fg-3">
          Add a condition to start narrowing the list.
        </p>
      ) : (
        <div className="space-y-2">
          {clause.children.map((child, index) =>
            child.kind === 'rule' ? (
              <RuleRow
                key={`rule-${index}`}
                rule={child}
                context={context}
                rows={rows}
                loading={loading}
                onChange={(rule) => setChild(index, rule)}
                onRemove={() => removeChild(index)}
              />
            ) : (
              <RuleGroupEditor
                key={`group-${index}`}
                clause={child}
                context={context}
                rows={rows}
                loading={loading}
                depth={depth + 1}
                onChange={(next) => setChild(index, next)}
                onRemove={() => removeChild(index)}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
};
