import { fieldKind } from '../contract';
import type { Clause, Criteria, Field, Operator, Ordering, QueryParseResult, Rule } from '../contract';
import {
  DATE_FUNCTIONS,
  isIsoDate,
  parseRelativeDate,
} from './dates';
import {
  DYNAMIC_FUNCTIONS,
  parseDynamicFunction,
  resolveFieldToken,
} from './fields';
import { isBooleanLiteral, toFiniteNumber } from './values';

const MAX_QUERY_LENGTH = 8192;
const MAX_TOKENS = 2048;
const MAX_DEPTH = 12;
const MAX_NODES = 200;
const MAX_LIST_VALUES = 200;
const MAX_ORDER_KEYS = 3;
const MAX_VALUE_LENGTH = 512;
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BINARY_OPERATORS = new Set(['=', '!=', '~', '!~', '<', '>', '<=', '>=']);
const RESERVED_WORDS = new Set(['and', 'or', 'not', 'in', 'is', 'empty', 'order', 'by', 'asc', 'desc']);

type Node = Rule | Clause;
type TokenKind = 'word' | 'string' | 'lparen' | 'rparen' | 'comma' | 'op' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

interface ValueAtom {
  value: string;
  pos: number;
}

class ParseFailure extends Error {
  readonly position: number;

  constructor(message: string, position: number) {
    super(message);
    this.position = position;
  }
}

function readQuoted(input: string, start: number): { value: string; end: number } {
  const quote = input[start] as string;
  let out = '';
  let index = start + 1;
  while (index < input.length) {
    const ch = input[index] as string;
    if (ch === quote) return { value: out, end: index + 1 };
    if (ch !== '\\') {
      out += ch;
      index += 1;
      continue;
    }
    index += 1;
    if (index >= input.length) {
      throw new ParseFailure(`Unterminated string starting at position ${start}`, start);
    }
    const escaped = input[index] as string;
    switch (escaped) {
      case 'n':
        out += '\n';
        index += 1;
        break;
      case 'r':
        out += '\r';
        index += 1;
        break;
      case 't':
        out += '\t';
        index += 1;
        break;
      case 'b':
        out += '\b';
        index += 1;
        break;
      case 'f':
        out += '\f';
        index += 1;
        break;
      case '\\':
      case '"':
      case "'":
      case '/':
        out += escaped;
        index += 1;
        break;
      case 'u': {
        const hex = input.slice(index + 1, index + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new ParseFailure(`Invalid unicode escape at position ${index - 1}`, index - 1);
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        index += 5;
        break;
      }
      default:
        throw new ParseFailure(`Invalid escape sequence "\\${escaped}" at position ${index - 1}`, index - 1);
    }
  }
  throw new ParseFailure(`Unterminated string starting at position ${start}`, start);
}

function lexQuery(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const push = (token: Token): void => {
    if (tokens.length >= MAX_TOKENS) {
      throw new ParseFailure(`Query has too many tokens (maximum ${MAX_TOKENS}) at position ${token.pos}`, token.pos);
    }
    tokens.push(token);
  };
  while (index < input.length) {
    const ch = input[index] as string;
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    const start = index;
    if (ch === '"' || ch === "'") {
      const quoted = readQuoted(input, index);
      push({ kind: 'string', value: quoted.value, pos: start });
      index = quoted.end;
      continue;
    }
    if (ch === '(') {
      push({ kind: 'lparen', value: ch, pos: start });
      index += 1;
      continue;
    }
    if (ch === ')') {
      push({ kind: 'rparen', value: ch, pos: start });
      index += 1;
      continue;
    }
    if (ch === ',') {
      push({ kind: 'comma', value: ch, pos: start });
      index += 1;
      continue;
    }
    if (ch === '=' || ch === '~' || ch === '<' || ch === '>' || ch === '!') {
      const next = input[index + 1];
      if (ch === '!' && next === '=') {
        push({ kind: 'op', value: '!=', pos: start });
        index += 2;
        continue;
      }
      if (ch === '!' && next === '~') {
        push({ kind: 'op', value: '!~', pos: start });
        index += 2;
        continue;
      }
      if (ch === '!' ) {
        throw new ParseFailure(`Unexpected "!" at position ${start}`, start);
      }
      if (ch === '<' && next === '=') {
        push({ kind: 'op', value: '<=', pos: start });
        index += 2;
        continue;
      }
      if (ch === '>' && next === '=') {
        push({ kind: 'op', value: '>=', pos: start });
        index += 2;
        continue;
      }
      push({ kind: 'op', value: ch, pos: start });
      index += 1;
      continue;
    }
    if (ch === '[' || ch === ']') {
      throw new ParseFailure(`Unexpected "${ch}" at position ${start}`, start);
    }
    let end = index;
    while (end < input.length) {
      const current = input[end] as string;
      if (/\s/.test(current) || '(),=!~<>"\'[]'.includes(current)) break;
      end += 1;
    }
    if (end === index) {
      throw new ParseFailure(`Unexpected character "${ch}" at position ${start}`, start);
    }
    const word = input.slice(index, end);
    index = end;
    if (word.toLowerCase() === 'cf' && input[index] === '[') {
      const bracketStart = index;
      index += 1;
      while (index < input.length && /\s/.test(input[index] as string)) index += 1;
      let content: string;
      if (input[index] === '"' || input[index] === "'") {
        const quoted = readQuoted(input, index);
        content = quoted.value;
        index = quoted.end;
        while (index < input.length && /\s/.test(input[index] as string)) index += 1;
        if (input[index] !== ']') {
          throw new ParseFailure(`Expected "]" to close custom field at position ${index}`, index);
        }
        index += 1;
      } else {
        const close = input.indexOf(']', index);
        if (close === -1) {
          throw new ParseFailure(`Unclosed custom field "cf[" at position ${bracketStart}`, bracketStart);
        }
        content = input.slice(index, close).trim();
        index = close + 1;
      }
      if (!content) {
        throw new ParseFailure(`Custom field name cannot be empty at position ${bracketStart}`, bracketStart);
      }
      if (content.length > MAX_VALUE_LENGTH) {
        throw new ParseFailure(`Custom field name is too long at position ${bracketStart}`, bracketStart);
      }
      push({ kind: 'word', value: `cf[${content}]`, pos: start });
      continue;
    }
    push({ kind: 'word', value: word, pos: start });
  }
  push({ kind: 'eof', value: '', pos: input.length });
  return tokens;
}

export function isValidDateLiteral(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (parseRelativeDate(trimmed)) return true;
  if (isIsoDate(trimmed)) return true;
  const fn = parseDynamicFunction(trimmed);
  return fn !== null && DATE_FUNCTIONS.has(fn.lower);
}

class Parser {
  private readonly tokens: Token[];
  private index = 0;
  private nodes = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  parseCriteria(): Criteria {
    let where: Clause;
    let order: Ordering[] = [];
    if (this.isWord(this.peek(), 'order') && this.isWord(this.peek(1), 'by')) {
      where = { kind: 'all', children: [] };
      order = this.parseOrderBy();
    } else if (this.peek().kind === 'eof') {
      where = { kind: 'all', children: [] };
    } else {
      const expression = this.parseOr(0);
      where = expression.kind === 'rule' ? { kind: 'all', children: [expression] } : expression;
      if (this.peek().kind !== 'eof') {
        if (this.isWord(this.peek(), 'order')) order = this.parseOrderBy();
        else this.failUnexpected(this.peek());
      }
    }
    if (this.peek().kind !== 'eof') this.failUnexpected(this.peek());
    return { where, order };
  }

  private parseOrderBy(): Ordering[] {
    this.next();
    if (!this.isWord(this.peek(), 'by')) this.fail('Expected BY after ORDER', this.peek().pos);
    this.next();
    const order: Ordering[] = [];
    if (this.peek().kind === 'eof') this.fail('Expected a field after ORDER BY', this.peek().pos);
    while (true) {
      const fieldTok = this.peek();
      if (fieldTok.kind !== 'word') this.fail('Expected a field in ORDER BY', fieldTok.pos);
      const field = resolveFieldToken(fieldTok.value);
      if (!field) this.fail(`Unknown field "${fieldTok.value}"`, fieldTok.pos);
      this.next();
      let direction: 'asc' | 'desc' = 'asc';
      const directionTok = this.peek();
      if (directionTok.kind === 'word') {
        const lower = directionTok.value.toLowerCase();
        if (lower === 'asc' || lower === 'desc') {
          direction = lower;
          this.next();
        }
      }
      if (order.some(entry => entry.field === field)) this.fail('Choose each sort field only once', fieldTok.pos);
      order.push({ field, direction });
      if (order.length > MAX_ORDER_KEYS) {
        this.fail(`Too many ORDER BY keys (maximum ${MAX_ORDER_KEYS})`, fieldTok.pos);
      }
      if (this.peek().kind === 'comma') {
        this.next();
        if (this.peek().kind === 'eof') {
          this.fail('Expected a field after "," in ORDER BY', this.peek().pos);
        }
        continue;
      }
      break;
    }
    return order;
  }

  private parseOr(depth: number): Node {
    const operands: Node[] = [this.parseAnd(depth)];
    let clausePos: number | null = null;
    while (this.isWord(this.peek(), 'or')) {
      const operator = this.next();
      if (clausePos === null) clausePos = operator.pos;
      operands.push(this.parseAnd(depth));
    }
    if (operands.length === 1) return operands[0] as Node;
    return this.makeClause('any', operands, clausePos ?? 0);
  }

  private parseAnd(depth: number): Node {
    const operands: Node[] = [this.parseUnary(depth)];
    let clausePos: number | null = null;
    while (this.isWord(this.peek(), 'and')) {
      const operator = this.next();
      if (clausePos === null) clausePos = operator.pos;
      operands.push(this.parseUnary(depth));
    }
    if (operands.length === 1) return operands[0] as Node;
    return this.makeClause('all', operands, clausePos ?? 0);
  }

  private parseUnary(depth: number): Node {
    const token = this.peek();
    if (this.isWord(token, 'not')) {
      this.next();
      if (depth + 1 > MAX_DEPTH) this.fail('Query is too deeply nested', token.pos);
      const operand = this.parseUnary(depth + 1);
      return this.applyNot(operand, token.pos);
    }
    return this.parsePrimary(depth);
  }

  private parsePrimary(depth: number): Node {
    const token = this.peek();
    if (token.kind === 'lparen') {
      this.next();
      if (depth + 1 > MAX_DEPTH) this.fail('Query is too deeply nested', token.pos);
      const expression = this.parseOr(depth + 1);
      const close = this.peek();
      if (close.kind !== 'rparen') this.fail('Expected ")"', close.pos);
      this.next();
      return expression;
    }
    return this.parseRule();
  }

  private parseRule(): Rule {
    const fieldTok = this.peek();
    if (fieldTok.kind !== 'word') this.fail('Expected a field name', fieldTok.pos);
    const field = resolveFieldToken(fieldTok.value);
    if (!field) this.fail(`Unknown field "${fieldTok.value}"`, fieldTok.pos);
    this.next();
    const opTok = this.peek();
    let operator: Operator = '=';
    let atoms: ValueAtom[] = [];
    if (opTok.kind === 'op') {
      if (!BINARY_OPERATORS.has(opTok.value)) this.fail(`Unknown operator "${opTok.value}"`, opTok.pos);
      this.next();
      operator = opTok.value as Operator;
      atoms = this.parseValuesForOperator(operator);
    } else if (opTok.kind === 'word') {
      const lower = opTok.value.toLowerCase();
      if (lower === 'in') {
        this.next();
        operator = 'IN';
        if (this.peek().kind !== 'lparen') this.fail('Expected "(" after IN', this.peek().pos);
        atoms = this.parseValueList();
      } else if (lower === 'not') {
        this.next();
        if (!this.isWord(this.peek(), 'in')) this.fail('Expected IN after NOT', this.peek().pos);
        this.next();
        operator = 'NOT IN';
        if (this.peek().kind !== 'lparen') this.fail('Expected "(" after NOT IN', this.peek().pos);
        atoms = this.parseValueList();
      } else if (lower === 'is') {
        this.next();
        let negated = false;
        if (this.isWord(this.peek(), 'not')) {
          this.next();
          negated = true;
        }
        if (!this.isWord(this.peek(), 'empty')) this.fail('Expected EMPTY after IS', this.peek().pos);
        this.next();
        operator = negated ? 'IS NOT EMPTY' : 'IS EMPTY';
        atoms = [];
      } else {
        this.fail(`Expected an operator after "${field}"`, opTok.pos);
      }
    } else {
      this.fail(`Expected an operator after "${field}"`, opTok.pos);
    }
    const values = this.validateRuleValues(field as Field, operator, atoms);
    this.bumpNode(fieldTok.pos);
    return { kind: 'rule', field: field as Field, op: operator, values };
  }

  private parseValuesForOperator(operator: Operator): ValueAtom[] {
    if (this.peek().kind === 'lparen') return this.parseValueList();
    if (this.peek().kind === 'eof') {
      this.fail(`Expected a value after "${operator}"`, this.peek().pos);
    }
    return [this.parseValueAtom()];
  }

  private parseValueList(): ValueAtom[] {
    const open = this.peek();
    if (open.kind !== 'lparen') this.fail('Expected "("', open.pos);
    this.next();
    if (this.peek().kind === 'rparen') this.fail('Expected at least one value', this.peek().pos);
    const values: ValueAtom[] = [];
    while (true) {
      if (this.peek().kind === 'rparen') this.fail('Expected a value', this.peek().pos);
      const atom = this.parseValueAtom();
      values.push(atom);
      if (values.length > MAX_LIST_VALUES) {
        this.fail(`Too many values in list (maximum ${MAX_LIST_VALUES})`, atom.pos);
      }
      const next = this.peek();
      if (next.kind === 'comma') {
        this.next();
        continue;
      }
      if (next.kind === 'rparen') {
        this.next();
        break;
      }
      this.fail('Expected "," or ")" in value list', next.pos);
    }
    return values;
  }

  private parseValueAtom(): ValueAtom {
    const token = this.peek();
    if (token.kind === 'string') {
      this.next();
      if (token.value.length > MAX_VALUE_LENGTH) this.fail('Value is too long', token.pos);
      return { value: token.value, pos: token.pos };
    }
    if (token.kind === 'word') {
      this.next();
      if (this.peek().kind === 'lparen') {
        const call = parseDynamicFunction(`${token.value}()`);
        if (!call || !DYNAMIC_FUNCTIONS.has(call.lower)) {
          this.fail(`Unknown function "${token.value}()"`, token.pos);
        }
        this.next();
        const close = this.peek();
        if (close.kind !== 'rparen') {
          this.fail(`Function "${token.value}()" takes no arguments`, close.pos);
        }
        this.next();
        const value = `${token.value}()`;
        if (value.length > MAX_VALUE_LENGTH) this.fail('Value is too long', token.pos);
        return { value, pos: token.pos };
      }
      if (RESERVED_WORDS.has(token.value.toLowerCase())) {
        this.fail(`Unexpected keyword "${token.value}" where a value was expected`, token.pos);
      }
      if (token.value.length > MAX_VALUE_LENGTH) this.fail('Value is too long', token.pos);
      return { value: token.value, pos: token.pos };
    }
    this.fail('Expected a value', token.pos);
  }

  private validateRuleValues(field: Field, operator: Operator, atoms: ValueAtom[]): string[] {
    if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') return [];
    if (!atoms.length) this.fail(`Operator "${operator}" requires a value`, 0);
    const kind = fieldKind(field);
    const isCustom = field.startsWith('cf[');
    if (field === 'blocked') {
      if (operator !== '~' && operator !== '!~') {
        for (const atom of atoms) {
          if (!isBooleanLiteral(atom.value)) {
            this.fail(`Invalid boolean value "${atom.value}" for blocked`, atom.pos);
          }
        }
      }
    } else if (!isCustom && kind === 'number' && operator !== '~' && operator !== '!~') {
      for (const atom of atoms) {
        if (!NUMBER_RE.test(atom.value.trim()) || toFiniteNumber(atom.value) === null) {
          this.fail(`Invalid number "${atom.value}" for ${field}`, atom.pos);
        }
      }
    } else if (!isCustom && kind === 'date') {
      for (const atom of atoms) {
        if (!isValidDateLiteral(atom.value)) {
          this.fail(`Invalid date value "${atom.value}" for ${field}`, atom.pos);
        }
      }
    }
    return atoms.map((atom) => atom.value);
  }

  private applyNot(node: Node, pos: number): Clause {
    if (node.kind === 'rule') {
      this.bumpNode(pos);
      return { kind: 'all', not: true, children: [node] };
    }
    if (node.not === true) return { kind: node.kind, children: node.children };
    return { kind: node.kind, children: node.children, not: true };
  }

  private makeClause(kind: 'all' | 'any', children: Node[], pos: number): Clause {
    this.bumpNode(pos);
    return { kind, children };
  }

  private bumpNode(pos: number): void {
    this.nodes += 1;
    if (this.nodes > MAX_NODES) {
      this.fail(`Query is too complex (maximum ${MAX_NODES} nodes)`, pos);
    }
  }

  private peek(offset = 0): Token {
    const position = Math.min(this.index + offset, this.tokens.length - 1);
    return this.tokens[position] as Token;
  }

  private next(): Token {
    const token = this.peek();
    if (this.index < this.tokens.length - 1) this.index += 1;
    return token;
  }

  private isWord(token: Token, word: string): boolean {
    return token.kind === 'word' && token.value.toLowerCase() === word;
  }

  private failUnexpected(token: Token): never {
    if (token.kind === 'eof') this.fail('Unexpected end of query', token.pos);
    if (token.kind === 'string') this.fail(`Unexpected string "${token.value}"`, token.pos);
    this.fail(`Unexpected token "${token.value}"`, token.pos);
  }

  private fail(message: string, position: number): never {
    throw new ParseFailure(`${message} at position ${position}`, position);
  }
}

export function parseQuery(text: string): QueryParseResult {
  try {
    if (typeof text !== 'string') {
      return { ok: false, error: 'Query must be text at position 0', position: 0 };
    }
    if (text.length > MAX_QUERY_LENGTH) {
      return {
        ok: false,
        error: `Query is too long (maximum ${MAX_QUERY_LENGTH} characters) at position ${MAX_QUERY_LENGTH}`,
        position: MAX_QUERY_LENGTH,
      };
    }
    const parser = new Parser(lexQuery(text));
    return { ok: true, value: parser.parseCriteria() };
  } catch (error) {
    if (error instanceof ParseFailure) {
      return { ok: false, error: error.message, position: error.position };
    }
    return { ok: false, error: 'Unable to parse query at position 0', position: 0 };
  }
}
