import React from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import type { Field, QueryContext, QueryRow, Rule } from '../contract';
import {
  defaultOperator,
  fieldOptions,
  operatorIsMulti,
  operatorLabel,
  operatorNeedsValue,
  operatorsFor,
} from './queryModel';
import { ValueEditor } from './ValueEditor';

export interface RuleRowProps {
  rule: Rule;
  context: QueryContext;
  rows: QueryRow[];
  loading?: boolean;
  onChange: (rule: Rule) => void;
  onRemove: () => void;
}

export const RuleRow: React.FC<RuleRowProps> = ({
  rule,
  context,
  rows,
  loading,
  onChange,
  onRemove,
}) => {
  const fields = fieldOptions(context);
  const operators = operatorsFor(rule.field, context);

  const changeField = (field: Field) => {
    const nextOperators = operatorsFor(field, context);
    const nextOp = nextOperators.includes(rule.op) ? rule.op : defaultOperator(field, context);
    onChange({ ...rule, field, op: nextOp, values: [] });
  };

  const changeOperator = (operator: Rule['op']) => {
    const nextValues = !operatorNeedsValue(operator)
      ? []
      : operatorIsMulti(operator)
        ? rule.values
        : rule.values.slice(0, 1);
    onChange({ ...rule, op: operator, values: nextValues });
  };

  return (
    <div
      role="group"
      aria-label="Condition"
      className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(118px,1fr)_122px_minmax(160px,1.8fr)_auto] sm:items-start"
    >
      <select
        aria-label="Field"
        value={rule.field}
        onChange={(event) => changeField(event.target.value as Field)}
        className={cn(inputClass, 'text-xs')}
      >
        {fields.map((option) => (
          <option key={option.field} value={option.field}>
            {option.label}
          </option>
        ))}
      </select>
      <select
        aria-label="Operator"
        value={rule.op}
        onChange={(event) => changeOperator(event.target.value as Rule['op'])}
        className={cn(inputClass, 'text-xs')}
      >
        {operators.map((operator) => (
          <option key={operator} value={operator}>
            {operatorLabel(operator, rule.field, context)}
          </option>
        ))}
      </select>
      <div className="min-w-0">
        <ValueEditor
          field={rule.field}
          operator={rule.op}
          values={rule.values}
          context={context}
          rows={rows}
          loading={loading}
          onChange={(values) => onChange({ ...rule, values })}
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="iconSm"
        aria-label="Remove condition"
        onClick={onRemove}
        className="justify-self-end text-fg-3 max-md:h-11 max-md:w-11"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
};
