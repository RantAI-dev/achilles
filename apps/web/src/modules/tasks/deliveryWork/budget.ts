import type { BudgetState, Currency } from './types';

export const CURRENCIES: readonly Currency[] = ['USD', 'IDR', 'SGD'];
export const MAX_AMOUNT = 1e14;

export interface BudgetSummary {
  remaining: number;
  remainingCents: number;
  overrun: boolean;
}

export interface BudgetInput {
  currency: string;
  budget: string;
  spent: string;
  committed: string;
}

export type BudgetValidation =
  | { ok: true; value: BudgetState }
  | { ok: false; errors: Record<string, string> };

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export function parseAmountInput(raw: string): { cents?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: 'Enter an amount.' };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return { error: 'Use a non-negative number with up to 2 decimal places.' };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { error: 'Enter a valid amount.' };
  if (n > MAX_AMOUNT) return { error: 'Amount is too large.' };
  return { cents: Math.round(n * 100) };
}

export function validateCurrency(value: string): value is Currency {
  return (CURRENCIES as readonly string[]).includes(value);
}

export function validateBudgetInput(input: BudgetInput): BudgetValidation {
  const errors: Record<string, string> = {};
  if (!validateCurrency(input.currency)) {
    errors.currency = 'Choose a supported currency: USD, IDR or SGD.';
  }
  const budget = parseAmountInput(input.budget);
  if (budget.error) errors.budget = `Approved budget: ${budget.error}`;
  const spent = parseAmountInput(input.spent);
  if (spent.error) errors.spent = `Paid to date: ${spent.error}`;
  const committed = parseAmountInput(input.committed);
  if (committed.error) errors.committed = `Outstanding commitments: ${committed.error}`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      currency: input.currency as Currency,
      budget: fromCents(budget.cents!),
      spent: fromCents(spent.cents!),
      committed: fromCents(committed.cents!),
    },
  };
}

export function budgetSummary(value: BudgetState): BudgetSummary {
  const remainingCents = toCents(value.budget) - toCents(value.spent) - toCents(value.committed);
  return {
    remainingCents,
    remaining: fromCents(remainingCents),
    overrun: remainingCents < 0,
  };
}

export function formatMoney(amount: number, currency: Currency): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export type PaymentResult =
  | { ok: true; value: BudgetState }
  | { ok: false; error: string };

/** Paying an outstanding commitment reduces committed and adds spent in one operation. */
export function payCommitment(budget: BudgetState, rawAmount: string): PaymentResult {
  const parsed = parseAmountInput(rawAmount);
  if (parsed.error) return { ok: false, error: parsed.error };
  const cents = parsed.cents ?? 0;
  if (cents <= 0) return { ok: false, error: 'Payment amount must be greater than zero.' };
  if (cents > toCents(budget.committed)) {
    return { ok: false, error: 'Payment amount cannot exceed outstanding commitments.' };
  }
  return {
    ok: true,
    value: {
      ...budget,
      committed: fromCents(toCents(budget.committed) - cents),
      spent: fromCents(toCents(budget.spent) + cents),
    },
  };
}
