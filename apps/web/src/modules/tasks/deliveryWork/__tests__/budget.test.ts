import { describe, expect, it } from 'bun:test';
import {
  budgetSummary,
  formatMoney,
  parseAmountInput,
  payCommitment,
  validateBudgetInput,
} from '../budget';
import { makeDelivery } from './fixtures';
import { payCommittedAmount, saveBudget } from '../lifecycle';

describe('budget arithmetic', () => {
  it('computes remaining = budget - spent - committed, including overrun', () => {
    expect(budgetSummary({ currency: 'USD', budget: 100, spent: 20, committed: 40 })).toEqual({
      remaining: 40,
      remainingCents: 4000,
      overrun: false,
    });
    expect(budgetSummary({ currency: 'USD', budget: 100, spent: 80, committed: 40 })).toEqual({
      remaining: -20,
      remainingCents: -2000,
      overrun: true,
    });
    expect(budgetSummary({ currency: 'USD', budget: 0.3, spent: 0.1, committed: 0.2 }).remaining).toBe(0);
  });

  it('pays a commitment by reducing committed and raising spent in one transaction', () => {
    const result = payCommitment({ currency: 'USD', budget: 100, spent: 20, committed: 40 }, '15.25');
    expect(result).toEqual({
      ok: true,
      value: { currency: 'USD', budget: 100, spent: 35.25, committed: 24.75 },
    });
    if (result.ok) {
      expect(budgetSummary(result.value).remaining).toBe(40);
    }
  });

  it('rejects invalid payment amounts without changing state', () => {
    const budget = { currency: 'USD' as const, budget: 100, spent: 20, committed: 40 };
    expect(payCommitment(budget, '0')).toEqual({
      ok: false,
      error: 'Payment amount must be greater than zero.',
    });
    expect(payCommitment(budget, '40.01').ok).toBe(false);
    expect(payCommitment(budget, '-1').ok).toBe(false);
  });

  it('validates amounts and currency precisely', () => {
    expect(parseAmountInput('12.345')).toEqual({
      error: 'Use a non-negative number with up to 2 decimal places.',
    });
    expect(parseAmountInput('')).toEqual({ error: 'Enter an amount.' });
    expect(parseAmountInput('12.5')).toEqual({ cents: 1250 });
    const invalid = validateBudgetInput({
      currency: 'EUR',
      budget: '10',
      spent: '-1',
      committed: 'abc',
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(Object.keys(invalid.errors).sort()).toEqual(['committed', 'currency', 'spent']);
    }
    const valid = validateBudgetInput({
      currency: 'IDR',
      budget: '100',
      spent: '20',
      committed: '40',
    });
    expect(valid).toEqual({
      ok: true,
      value: { currency: 'IDR', budget: 100, spent: 20, committed: 40 },
    });
  });

  it('formats money and saves/pays through lifecycle with history', () => {
    expect(formatMoney(40, 'USD')).toBe('$40.00');
    const delivery = makeDelivery();
    const saved = saveBudget(
      delivery,
      { currency: 'USD', budget: '100', spent: '20', committed: '40' },
      'lead',
      '2026-12-10T10:00:00.000Z'
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(budgetSummary(saved.value.budget).remaining).toBe(40);
    expect(saved.value.history[0].action).toBe('Budget updated');

    const paid = payCommittedAmount(saved.value, '10', 'lead', '2026-12-10T11:00:00.000Z');
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.value.budget.spent).toBe(30);
    expect(paid.value.budget.committed).toBe(30);
    expect(budgetSummary(paid.value.budget).remaining).toBe(40);
  });
});
