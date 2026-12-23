import type { CardView } from './chatStore';
import { charLength } from './http';
import type { FieldError } from './http';
import { createDocCardHandler } from './cards/docCard';
import { createPollCardHandler } from './cards/pollCard';

export interface CardActionInput {
  actionId: string;
  value: unknown;
}

export type CardCreateResult =
  | { ok: true; normalized: unknown; state: unknown; view: CardView }
  | { ok: false; errors: FieldError[] };

export type CardActResult =
  | { kind: 'unchanged' }
  | { kind: 'changed'; state: unknown; view: CardView }
  | { kind: 'forbidden' }
  | { kind: 'bad_value'; errors: FieldError[] }
  | { kind: 'conflict'; message: string };

/** The demo mirror of the server's `CardHandler` trait (docs/chat.md PR3b, routes 26-27). */
export interface DemoCardHandler {
  cardType: string;
  isClientCreatable: boolean;
  /** Pure: normalizes the input, returns the hashable form, the handler state and the first view. */
  create(authorUserId: string, input: unknown): CardCreateResult;
  act(state: unknown, actorUserId: string, input: CardActionInput): CardActResult;
}

export interface CardStateRecord {
  cardType: string;
  state: unknown;
}

export const CARD_TITLE_MAX = 200;
export const CARD_TEXT_MAX = 2000;
export const CARD_STATUS_MAX = 40;
export const MAX_CARD_FIELDS = 20;
export const CARD_FIELD_LABEL_MAX = 80;
export const CARD_FIELD_VALUE_MAX = 200;
export const MAX_CARD_ACTIONS = 12;
export const MAX_CARD_SELECTED_USERS = 50;

/** The CardView limits of docs/chat.md "Shapes"; a handler that breaks them must not be stored. */
export function isCardViewWithinLimits(view: CardView): boolean {
  const titleLen = charLength(view.title);
  if (titleLen < 1 || titleLen > CARD_TITLE_MAX) return false;
  if (view.text !== null && charLength(view.text) > CARD_TEXT_MAX) return false;
  if (view.status !== null && charLength(view.status) > CARD_STATUS_MAX) return false;
  if (view.fields.length > MAX_CARD_FIELDS) return false;
  for (const field of view.fields) {
    if (charLength(field.label) > CARD_FIELD_LABEL_MAX) return false;
    if (charLength(field.value) > CARD_FIELD_VALUE_MAX) return false;
  }
  if (view.actions.length > MAX_CARD_ACTIONS) return false;
  for (const action of view.actions) {
    if (action.selectedUserIds.length > MAX_CARD_SELECTED_USERS) return false;
  }
  return true;
}

/**
 * JSON with object keys sorted, so two idempotency hash inputs that differ only in key order
 * compare equal (docs/chat.md route 26: "with object keys sorted").
 */
export function stableJsonString(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonString).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonString(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Holds card handler state per message and the handler registry. */
export class ChatCardStore {
  private states = new Map<string, CardStateRecord>();
  private handlers = new Map<string, DemoCardHandler>();

  constructor() {
    this.register(createPollCardHandler());
    this.register(createDocCardHandler());
  }

  reset(): void {
    this.states.clear();
  }

  register(handler: DemoCardHandler): void {
    this.handlers.set(handler.cardType, handler);
  }

  get(cardType: string): DemoCardHandler | undefined {
    return this.handlers.get(cardType);
  }

  getState(messageId: string): CardStateRecord | undefined {
    return this.states.get(messageId);
  }

  setState(messageId: string, record: CardStateRecord): void {
    this.states.set(messageId, record);
  }
}
