import { FIELD_TITLES, type Explorer } from './contract';

const bytes = (value: string) => new TextEncoder().encode(value).length;
type Obj = Record<string, unknown>;
const only = (value: unknown, keys: string[]): value is Obj =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

function isField(value: unknown) {
  if (typeof value !== 'string') return false;
  if (Object.hasOwn(FIELD_TITLES, value)) return true;
  const custom = /^cf\[([^\[\]]+)\]$/.exec(value)?.[1];
  return !!custom?.trim() && bytes(custom) <= 160;
}

function isOrdering(input: unknown, grouped: boolean) {
  if (!Array.isArray(input) || input.length > (grouped ? 2 : 3)) return false;
  const seen = new Set<unknown>();
  return input.every(key => {
    if (!only(key, grouped ? ['field', 'direction', 'bucket'] : ['field', 'direction'])) return false;
    if (!isField(key.field) || seen.has(key.field)) return false;
    seen.add(key.field);
    return (key.direction === 'asc' || key.direction === 'desc') &&
      (!grouped || ['value', 'day', 'week', 'month', 'relative'].some(mode => mode === key.bucket));
  });
}

/** Validate persisted data before handing it to either the evaluator or visual editor. */
export function isExplorer(value: unknown): value is Explorer {
  let remaining = 200;
  function visit(node: unknown, depth: number): boolean {
    if (depth > 12 || --remaining < 0 || !only(node, ['kind', 'children', 'not', 'field', 'op', 'values'])) return false;
    if (node.kind === 'all' || node.kind === 'any') {
      return only(node, ['kind', 'not', 'children']) &&
        (!Object.hasOwn(node, 'not') || typeof node.not === 'boolean') &&
        Array.isArray(node.children) && (depth === 0 || node.children.length > 0) &&
        node.children.every(child => visit(child, depth + 1));
    }
    if (depth === 0 || node.kind !== 'rule' || !only(node, ['kind', 'field', 'op', 'values']) ||
      !isField(node.field) || !Array.isArray(node.values) ||
      !node.values.every(v => typeof v === 'string' && bytes(v) <= 2048)) return false;
    const size = node.values.length;
    switch (node.op) {
      case 'IS EMPTY': case 'IS NOT EMPTY': return size === 0;
      case 'IN': case 'NOT IN': return size >= 1 && size <= 500;
      case '=': case '!=': case '~': case '!~': case '>': case '<': case '>=': case '<=': return size === 1;
      default: return false;
    }
  }
  return only(value, ['where', 'order', 'groups']) && visit(value.where, 0) &&
    isOrdering(value.order, false) && isOrdering(value.groups, true) && bytes(JSON.stringify(value)) <= 65536;
}
