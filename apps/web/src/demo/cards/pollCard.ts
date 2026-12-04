import type { CardView } from '../chatStore';
import type { CardActResult, CardCreateResult, DemoCardHandler } from '../chatStoreCards';
import { charLength, escapeJsonPointer, fieldError, trimWhitespace } from '../http';
import type { FieldError } from '../http';

export const POLL_CARD_TYPE = 'chat.poll';
export const POLL_CLOSE_LABEL = 'Close poll';
const POLL_QUESTION_MAX = 200;
const POLL_MIN_OPTIONS = 2;
const POLL_MAX_OPTIONS = 10;
const POLL_OPTION_MAX = 80;
const MAX_POLL_SELECTED_VOTERS = 50;
const OPTION_ID_RE = /^o(\d+)$/;

/** The schema types a card action's `value` as `Record<string, never> | null`; cards write objects. */
function cardValue(value: Record<string, unknown> | null): Record<string, never> | null {
  return value === null ? null : (value as unknown as Record<string, never>);
}

export interface PollState {
  authorId: string;
  question: string;
  options: string[];
  closed: boolean;
  /** One row per voter: userId -> optionId, as `chat_poll_votes` on the server. */
  votes: Record<string, string>;
}

function optionId(index: number): string {
  return `o${index}`;
}

function normalizePollInput(
  input: unknown
): { ok: true; question: string; options: string[] } | { ok: false; errors: FieldError[] } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      errors: [fieldError('/input', 'invalid_type', 'input must be a JSON object.')],
    };
  }
  const obj = input as Record<string, unknown>;
  const errors: FieldError[] = [];
  // Only question and options are known; each unknown key is its own error, in sorted key order
  // like the server's map (poll.rs parse_input).
  for (const key of Object.keys(obj).sort()) {
    if (key !== 'question' && key !== 'options') {
      errors.push(fieldError(`/input/${escapeJsonPointer(key)}`, 'unknown', 'Unknown field.'));
    }
  }

  const rawQuestion = obj.question;
  const question = typeof rawQuestion === 'string' ? trimWhitespace(rawQuestion) : null;
  if (question === null || question.length === 0 || charLength(question) > POLL_QUESTION_MAX) {
    errors.push(fieldError('/input/question', 'invalid', 'Provide a question of 1 to 200 characters.'));
  }

  const rawOptions = obj.options;
  const options: string[] = [];
  if (!Array.isArray(rawOptions) || rawOptions.length < POLL_MIN_OPTIONS || rawOptions.length > POLL_MAX_OPTIONS) {
    errors.push(fieldError('/input/options', 'invalid', 'Provide between 2 and 10 options.'));
  } else {
    const seen = new Set<string>();
    for (let i = 0; i < rawOptions.length; i += 1) {
      const item = rawOptions[i];
      if (typeof item !== 'string') {
        errors.push(fieldError(`/input/options/${i}`, 'invalid_type', 'Each option must be a string.'));
        continue;
      }
      const trimmed = trimWhitespace(item);
      if (trimmed.length === 0 || charLength(trimmed) > POLL_OPTION_MAX) {
        errors.push(fieldError(`/input/options/${i}`, 'invalid', 'Use 1 to 80 characters per option.'));
        continue;
      }
      if (seen.has(trimmed)) {
        errors.push(fieldError(`/input/options/${i}`, 'duplicate', 'Options must be distinct.'));
        continue;
      }
      seen.add(trimmed);
      options.push(trimmed);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, question: question as string, options };
}

/** The view is derived from state and is the same for every viewer (docs/chat.md PR3b "chat.poll"). */
function renderPollView(state: PollState): CardView {
  const votersByOption = new Map<string, string[]>();
  for (const [userId, vote] of Object.entries(state.votes)) {
    let list = votersByOption.get(vote);
    if (!list) {
      list = [];
      votersByOption.set(vote, list);
    }
    list.push(userId);
  }
  for (const list of votersByOption.values()) {
    list.sort();
  }

  const fields = state.options.map((label, i) => ({
    label,
    value: String(votersByOption.get(optionId(i))?.length ?? 0),
  }));

  const actions: CardView['actions'] = state.options.map((label, i) => ({
    id: 'vote',
    label,
    style: 'default',
    value: cardValue({ optionId: optionId(i) }),
    isDisabled: state.closed,
    allowedUserIds: null,
    selectedUserIds: (votersByOption.get(optionId(i)) ?? []).slice(0, MAX_POLL_SELECTED_VOTERS),
  }));
  actions.push({
    id: 'close',
    label: POLL_CLOSE_LABEL,
    style: 'danger',
    value: null,
    isDisabled: state.closed,
    allowedUserIds: [state.authorId],
    selectedUserIds: [],
  });

  return {
    cardType: POLL_CARD_TYPE,
    title: state.question,
    text: null,
    status: state.closed ? 'Closed' : null,
    fields,
    actions,
  };
}

function parseVoteOptionId(
  value: unknown,
  options: readonly string[]
): { ok: true; optionId: string } | { ok: false; errors: FieldError[] } {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      errors: [fieldError('/value/optionId', 'invalid', 'Provide value.optionId as an option id.')],
    };
  }
  const raw = (value as Record<string, unknown>).optionId;
  if (typeof raw !== 'string') {
    return {
      ok: false,
      errors: [fieldError('/value/optionId', 'invalid', 'Provide value.optionId as an option id.')],
    };
  }
  const match = OPTION_ID_RE.exec(raw);
  const index = match ? Number(match[1]) : -1;
  // Only the canonical id counts: "o01" is not "o1" (poll.rs option_index).
  if (!match || String(index) !== match[1] || index >= options.length) {
    return {
      ok: false,
      errors: [fieldError('/value/optionId', 'invalid', 'That is not an option of this poll.')],
    };
  }
  return { ok: true, optionId: optionId(index) };
}

function actPoll(
  state: PollState,
  actorUserId: string,
  actionId: string,
  value: unknown
): CardActResult {
  if (actionId === 'vote') {
    // The option is checked before the closed state, so an unknown option is 400 even on a closed poll.
    const parsed = parseVoteOptionId(value, state.options);
    if (!parsed.ok) return { kind: 'bad_value', errors: parsed.errors };
    if (state.closed) {
      return { kind: 'conflict', message: 'This poll is closed.' };
    }
    if (state.votes[actorUserId] === parsed.optionId) {
      return { kind: 'unchanged' };
    }
    state.votes[actorUserId] = parsed.optionId;
    return { kind: 'changed', state, view: renderPollView(state) };
  }
  if (actionId === 'close') {
    if (actorUserId !== state.authorId) {
      return { kind: 'forbidden' };
    }
    if (state.closed) {
      return { kind: 'unchanged' };
    }
    state.closed = true;
    return { kind: 'changed', state, view: renderPollView(state) };
  }
  // Route 27 only dispatches action ids the current view lists, so this line is unreachable.
  return {
    kind: 'bad_value',
    errors: [fieldError('/actionId', 'invalid', 'That is not an action of this card.')],
  };
}

export function createPollCardHandler(): DemoCardHandler {
  return {
    cardType: POLL_CARD_TYPE,
    isClientCreatable: true,
    create(authorUserId: string, input: unknown): CardCreateResult {
      const parsed = normalizePollInput(input);
      if (!parsed.ok) return parsed;
      const state: PollState = {
        authorId: authorUserId,
        question: parsed.question,
        options: parsed.options,
        closed: false,
        votes: {},
      };
      return {
        ok: true,
        normalized: { question: parsed.question, options: parsed.options },
        state,
        view: renderPollView(state),
      };
    },
    act(state, actorUserId, input) {
      return actPoll(state as PollState, actorUserId, input.actionId, input.value);
    },
  };
}
