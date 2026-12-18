import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  checkIntField,
  checkMoneyShape,
  checkStringField,
  cloneJson,
  conflict,
  deliveryExtras,
  invalidBody,
  invalidField,
  loadBudget,
  lookupReceipt,
  notFound,
  nowIso,
  parseIdValue,
  requireBudgetAccess,
  requireIdempotencyKey,
  saveReceipt,
  trimmedText,
  validCurrency,
  validateKeys,
  withDeliveryContext,
  type Money,
  type ProjectBudgetRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';

interface UpsertBudgetInput {
  expectedVersion: number | null;
  budget: Money;
  spent: Money;
  committed: Money;
  note: string | null;
}

interface RecordBudgetPaymentInput {
  expectedVersion: number;
  payment: Money;
  reduceCommittedAmount: number | null;
  note: string | null;
}

function parseUpsertBudget(
  obj: Record<string, unknown>
): { ok: true; value: UpsertBudgetInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['expectedVersion', 'budget', 'spent', 'committed', 'note']),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { nullable: true });
  checkMoneyShape(obj, 'budget', errors);
  checkMoneyShape(obj, 'spent', errors);
  checkMoneyShape(obj, 'committed', errors);
  checkStringField(obj, 'note', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion:
        obj.expectedVersion === undefined || obj.expectedVersion === null
          ? null
          : (obj.expectedVersion as number),
      budget: obj.budget as Money,
      spent: obj.spent as Money,
      committed: obj.committed as Money,
      note:
        obj.note === undefined || obj.note === null
          ? null
          : (obj.note as string),
    },
  };
}

function parseRecordBudgetPayment(
  obj: Record<string, unknown>
): { ok: true; value: RecordBudgetPaymentInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['expectedVersion', 'payment', 'reduceCommittedAmount', 'note']),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkMoneyShape(obj, 'payment', errors);
  checkIntField(obj, 'reduceCommittedAmount', errors, { nullable: true });
  checkStringField(obj, 'note', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      payment: obj.payment as Money,
      reduceCommittedAmount:
        obj.reduceCommittedAmount === undefined ||
        obj.reduceCommittedAmount === null
          ? null
          : (obj.reduceCommittedAmount as number),
      note:
        obj.note === undefined || obj.note === null
          ? null
          : (obj.note as string),
    },
  };
}

export function handleGetBudget(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const access = requireBudgetAccess(d, projectParsed.value, false);
    if (!access.ok) return access.response;
    const budget = loadBudget(d, projectParsed.value);
    if (!budget) return notFound(ctx);
    return jsonResponse(budget, 200, ctx.requestId);
  });
}

export function handleUpsertBudget(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseUpsertBudget(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const projectId = projectParsed.value;
    const access = requireBudgetAccess(d, projectId, true);
    if (!access.ok) return access.response;
    const input = shape.value;
    const currency = validCurrency(input.budget.currency);
    if (currency === null) return invalidField(ctx, '/budget/currency');
    const spentCurrency = validCurrency(input.spent.currency);
    if (spentCurrency === null) return invalidField(ctx, '/spent/currency');
    const committedCurrency = validCurrency(input.committed.currency);
    if (committedCurrency === null) {
      return invalidField(ctx, '/committed/currency');
    }
    if (currency !== spentCurrency || currency !== committedCurrency) {
      return invalidField(ctx, '/spent/currency');
    }
    if (input.budget.amount < 0) return invalidField(ctx, '/budget/amount');
    if (input.spent.amount < 0) return invalidField(ctx, '/spent/amount');
    if (input.committed.amount < 0) {
      return invalidField(ctx, '/committed/amount');
    }
    const remaining =
      input.budget.amount - input.spent.amount - input.committed.amount;
    if (!Number.isSafeInteger(remaining)) {
      return invalidField(ctx, '/budget/amount');
    }
    if (input.note !== null && trimmedText(input.note, 1, 500) === null) {
      return invalidField(ctx, '/note');
    }
    const extras = deliveryExtras(d.state);
    const existing = extras.budgets.get(projectId);
    const now = nowIso();
    if (!existing) {
      if (input.expectedVersion !== null && input.expectedVersion !== 0) {
        return conflict(ctx);
      }
      extras.budgets.set(projectId, {
        currency,
        budgetMinor: input.budget.amount,
        spentMinor: input.spent.amount,
        committedMinor: input.committed.amount,
        version: 1,
        updatedAt: now,
      });
    } else {
      if (
        existing.currency !== currency ||
        input.expectedVersion !== existing.version
      ) {
        return conflict(ctx);
      }
      extras.budgets.set(projectId, {
        ...existing,
        budgetMinor: input.budget.amount,
        spentMinor: input.spent.amount,
        committedMinor: input.committed.amount,
        version: existing.version + 1,
        updatedAt: now,
      });
    }
    const result = loadBudget(d, projectId) as ProjectBudgetRow;
    audit(d, 'work.project_budget_updated', 'project', projectId);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleRecordBudgetPayment(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseRecordBudgetPayment(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const projectId = projectParsed.value;
    const access = requireBudgetAccess(d, projectId, true);
    if (!access.ok) return access.response;
    const input = shape.value;
    const route = `/projects/${projectId}/budget/payments`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    const currency = validCurrency(input.payment.currency);
    if (currency === null) return invalidField(ctx, '/payment/currency');
    if (input.payment.amount <= 0) {
      return invalidField(ctx, '/payment/amount');
    }
    if (input.note !== null && trimmedText(input.note, 1, 500) === null) {
      return invalidField(ctx, '/note');
    }
    const extras = deliveryExtras(d.state);
    const record = extras.budgets.get(projectId);
    if (!record) return notFound(ctx);
    if (
      record.currency !== currency ||
      record.version !== input.expectedVersion
    ) {
      return conflict(ctx);
    }
    let reduceCommitted: number;
    if (input.reduceCommittedAmount !== null) {
      if (
        input.reduceCommittedAmount < 0 ||
        input.reduceCommittedAmount > record.committedMinor
      ) {
        return invalidField(ctx, '/reduceCommittedAmount');
      }
      reduceCommitted = input.reduceCommittedAmount;
    } else {
      reduceCommitted = Math.min(input.payment.amount, record.committedMinor);
    }
    const nextSpent = record.spentMinor + input.payment.amount;
    if (!Number.isSafeInteger(nextSpent)) {
      return invalidField(ctx, '/payment/amount');
    }
    const nextCommitted = record.committedMinor - reduceCommitted;
    extras.budgets.set(projectId, {
      ...record,
      spentMinor: nextSpent,
      committedMinor: nextCommitted,
      version: record.version + 1,
      updatedAt: nowIso(),
    });
    const result = loadBudget(d, projectId) as ProjectBudgetRow;
    audit(d, 'work.project_budget_payment_recorded', 'project', projectId);
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}
