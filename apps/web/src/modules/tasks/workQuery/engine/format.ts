import type { Clause, Criteria, Field, Rule } from '../contract';
import { parseRelativeDate } from './dates';
import {
  DYNAMIC_FUNCTIONS,
  formatFieldName,
  isKnownField,
  parseDynamicFunction,
  quoteDouble,
} from './fields';

const MAX_FORMAT_DEPTH = 100;
const SAFE_BARE_RE = /^[A-Za-z0-9_./:+-]+$/;
const RESERVED_BARE = new Set(['and', 'or', 'not', 'in', 'is', 'empty', 'order', 'by', 'asc', 'desc']);
const BINARY_OPERATORS = new Set(['=', '!=', '~', '!~', '<', '>', '<=', '>=']);

function formatValue(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Invalid query value');
  const trimmed = raw.trim();
  if (raw === trimmed) {
    const fn = parseDynamicFunction(raw);
    if (fn && DYNAMIC_FUNCTIONS.has(fn.lower)) return `${fn.name}()`;
    if (parseRelativeDate(raw)) return raw;
    if (SAFE_BARE_RE.test(raw) && !RESERVED_BARE.has(raw.toLowerCase())) return raw;
  }
  return quoteDouble(raw);
}

function formatRule(rule: Rule): string {
  if (!rule || rule.kind !== 'rule') throw new Error('Invalid query rule');
  if (!isKnownField(rule.field)) throw new Error(`Unknown field "${String(rule.field)}"`);
  const field = formatFieldName(rule.field);
  const operator = rule.op;
  const values = Array.isArray(rule.values) ? rule.values : [];
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') return `${field} ${operator}`;
  if (operator === 'IN' || operator === 'NOT IN') {
    if (!values.length) throw new Error(`Missing value for ${field} ${operator}`);
    return `${field} ${operator} (${values.map(formatValue).join(', ')})`;
  }
  if (!BINARY_OPERATORS.has(operator)) throw new Error(`Unknown operator "${String(operator)}"`);
  if (!values.length) throw new Error(`Missing value for ${field} ${operator}`);
  if (values.length === 1) return `${field} ${operator} ${formatValue(values[0] as string)}`;
  return `${field} ${operator} (${values.map(formatValue).join(', ')})`;
}

function formatClause(clause: Clause, depth: number): string {
  if (!clause || (clause.kind !== 'all' && clause.kind !== 'any')) throw new Error('Invalid query clause');
  if (depth > MAX_FORMAT_DEPTH) throw new Error('Query is too deeply nested');
  const children = Array.isArray(clause.children) ? clause.children : [];
  if (!children.length) return '';
  const parts: string[] = [];
  for (const child of children) {
    if (child.kind === 'rule') {
      parts.push(formatRule(child));
    } else if (child.kind === 'all' || child.kind === 'any') {
      const inner = formatClause(child, depth + 1);
      if (inner) parts.push(`(${inner})`);
    } else {
      throw new Error('Invalid query node');
    }
  }
  if (!parts.length) return '';
  if (clause.not === true) {
    if (children.length === 1 && children[0]?.kind === 'rule') return `NOT ${parts[0]}`;
    if (children.length === 1 && children[0] && children[0].kind !== 'rule') {
      const inner = formatClause(children[0] as Clause, depth + 1);
      if (inner) return `NOT (${inner})`;
    }
    const joined = children
      .map((child) => (child.kind === 'rule' ? formatRule(child) : `(${formatClause(child, depth + 1)})`))
      .join(clause.kind === 'all' ? ' AND ' : ' OR ');
    return `NOT (${joined})`;
  }
  return parts.join(clause.kind === 'all' ? ' AND ' : ' OR ');
}

export function formatQuery(criteria: Criteria): string {
  if (!criteria || typeof criteria !== 'object') throw new Error('Invalid query criteria');
  const where = criteria.where;
  if (!where || typeof where !== 'object' || (where.kind !== 'all' && where.kind !== 'any')) {
    throw new Error('Invalid query criteria');
  }
  const whereText = formatClause(where, 0);
  const order = Array.isArray(criteria.order) ? criteria.order : [];
  const orderParts = order.map((entry) => {
    if (!entry || !isKnownField(entry.field)) {
      throw new Error(`Unknown field "${String(entry?.field)}"`);
    }
    if (entry.direction !== 'asc' && entry.direction !== 'desc') {
      throw new Error(`Invalid sort direction "${String(entry.direction)}"`);
    }
    return `${formatFieldName(entry.field as Field)} ${entry.direction.toUpperCase()}`;
  });
  const orderText = orderParts.length ? `ORDER BY ${orderParts.join(', ')}` : '';
  return [whereText, orderText].filter(Boolean).join(' ');
}
