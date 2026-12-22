import { fieldKind } from '../contract';
import type { Clause, Criteria, Ordering, QueryContext, QueryRow, Rule } from '../contract';
import { isKnownField } from './fields';
import { sortRows } from './order';
import { dedupeRowsById } from './rows';
import {
  compareOrderedValues,
  isEmptyRowValue,
  matchesContains,
  matchesEquality,
  matchesOrderedOperator,
  resolveQueryValue,
  rowScalars,
} from './values';

const MAX_EVAL_DEPTH = 100;
const MAX_EVAL_NODES = 5000;
const OPERATORS = new Set([
  '=',
  '!=',
  'IN',
  'NOT IN',
  '~',
  '!~',
  '<',
  '>',
  '<=',
  '>=',
  'IS EMPTY',
  'IS NOT EMPTY',
]);

function validateRule(rule: Rule): void {
  if (!rule || rule.kind !== 'rule') throw new Error('Invalid query rule');
  if (!isKnownField(rule.field)) throw new Error(`Unknown field "${String(rule.field)}"`);
  if (!OPERATORS.has(rule.op)) throw new Error(`Unknown operator "${String(rule.op)}"`);
  if (!Array.isArray(rule.values)) throw new Error('Invalid query rule values');
  for (const value of rule.values) {
    if (typeof value !== 'string') throw new Error('Invalid query value');
  }
}

function validateClause(clause: Clause, depth: number, state: { count: number }): void {
  if (!clause || (clause.kind !== 'all' && clause.kind !== 'any')) throw new Error('Invalid query clause');
  if (depth > MAX_EVAL_DEPTH) throw new Error('Query is too deeply nested');
  state.count += 1;
  if (state.count > MAX_EVAL_NODES) throw new Error('Query is too complex');
  if (!Array.isArray(clause.children)) throw new Error('Invalid query clause children');
  for (const child of clause.children) {
    if (!child || typeof child !== 'object') throw new Error('Invalid query node');
    if (child.kind === 'rule') {
      state.count += 1;
      if (state.count > MAX_EVAL_NODES) throw new Error('Query is too complex');
      validateRule(child);
    } else if (child.kind === 'all' || child.kind === 'any') {
      validateClause(child, depth + 1, state);
    } else {
      throw new Error('Invalid query node');
    }
  }
}

function validateOrdering(entry: Ordering): void {
  if (!entry || typeof entry !== 'object') throw new Error('Invalid ordering');
  if (!isKnownField(entry.field)) throw new Error(`Unknown field "${String(entry.field)}"`);
  if (entry.direction !== 'asc' && entry.direction !== 'desc') {
    throw new Error(`Invalid sort direction "${String(entry.direction)}"`);
  }
}

function evaluateRule(rule: Rule, row: QueryRow, context: QueryContext): boolean {
  const rawValue = row.values?.[rule.field];
  if (rule.op === 'IS EMPTY') return isEmptyRowValue(rawValue);
  if (rule.op === 'IS NOT EMPTY') return !isEmptyRowValue(rawValue);
  const negative = rule.op === '!=' || rule.op === 'NOT IN' || rule.op === '!~';
  if (isEmptyRowValue(rawValue)) return false;
  const elements = rowScalars(rawValue);
  if (!elements.length) return false;
  const kind = fieldKind(rule.field, context);
  const queries = rule.values.map((value) => resolveQueryValue(value, kind, context));
  if (!queries.length) return false;
  const matchesElement = (element: string | number): boolean => {
    if (rule.op === '=' || rule.op === 'IN' || rule.op === '!=' || rule.op === 'NOT IN') {
      return queries.some((query) => matchesEquality(rule.field, element, query, kind, context));
    }
    if (rule.op === '~' || rule.op === '!~') {
      return queries.some((query) => matchesContains(rule.field, element, query, kind, context));
    }
    if (rule.op === '<' || rule.op === '>' || rule.op === '<=' || rule.op === '>=') {
      return queries.some((query) =>
        matchesOrderedOperator(
          rule.op as '<' | '>' | '<=' | '>=',
          compareOrderedValues(rule.field, element, query, kind, context),
        ),
      );
    }
    return false;
  };
  const anyMatch = elements.some(matchesElement);
  return negative ? !anyMatch : anyMatch;
}

function evaluateNode(node: Rule | Clause, row: QueryRow, context: QueryContext, depth: number): boolean {
  if (depth > MAX_EVAL_DEPTH) throw new Error('Query is too deeply nested');
  if (node.kind === 'rule') return evaluateRule(node, row, context);
  let result = node.kind === 'all';
  if (node.kind === 'all') {
    for (const child of node.children) {
      if (!evaluateNode(child, row, context, depth + 1)) {
        result = false;
        break;
      }
    }
  } else {
    result = false;
    for (const child of node.children) {
      if (evaluateNode(child, row, context, depth + 1)) {
        result = true;
        break;
      }
    }
  }
  return node.not === true ? !result : result;
}

export function filterRows(rows: QueryRow[], criteria: Criteria, context: QueryContext): QueryRow[] {
  if (!Array.isArray(rows)) throw new Error('Invalid rows');
  if (!criteria || typeof criteria !== 'object' || !criteria.where) {
    throw new Error('Invalid query criteria');
  }
  validateClause(criteria.where, 0, { count: 0 });
  const order = Array.isArray(criteria.order) ? criteria.order : [];
  for (const entry of order) validateOrdering(entry);
  const unique = dedupeRowsById(rows);
  const filtered = unique.filter((row) => evaluateNode(criteria.where, row, context, 0));
  return sortRows(filtered, order, context);
}
