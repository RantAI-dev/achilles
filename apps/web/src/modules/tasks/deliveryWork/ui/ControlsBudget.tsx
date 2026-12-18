import React, { useState } from 'react';
import { Wallet } from 'lucide-react';
import { budgetSummary, formatMoney, validateBudgetInput } from '../budget';
import { payCommittedAmount, saveBudget } from '../lifecycle';
import {
  Badge,
  ButtonRow,
  DialogShell,
  Field,
  FormError,
  GhostButton,
  PrimaryButton,
  ReadOnlyNote,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
  inputClass,
  selectClass,
} from './shared';
import type { ProjectTabProps } from './context';
import type { Currency } from '../types';

export const ControlsBudget: React.FC<ProjectTabProps> = (tab) => {
  const { delivery, access, current, commit } = tab;
  const budget = delivery.budget;
  const summary = budgetSummary(budget);
  const editable = access.canManageBudget && delivery.status === 'active';
  const hasState = budget.budget !== 0 || budget.spent !== 0 || budget.committed !== 0;

  const [editOpen, setEditOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [draft, setDraft] = useState({
    currency: budget.currency,
    budget: String(budget.budget),
    spent: String(budget.spent),
    committed: String(budget.committed),
  });
  const [payAmount, setPayAmount] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');

  if (!access.canReadBudget) {
    return (
      <SurfaceSection>
        <SectionHeading>Budget</SectionHeading>
        <ReadOnlyNote>
          Budget details are restricted to project leads and Finance. Amounts, currency and commitments are hidden.
        </ReadOnlyNote>
      </SurfaceSection>
    );
  }

  const startEdit = () => {
    setDraft({
      currency: budget.currency,
      budget: String(budget.budget),
      spent: String(budget.spent),
      committed: String(budget.committed),
    });
    setErrors({});
    setFormError('');
    setEditOpen(true);
  };

  const submitBudget = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    setErrors({});
    const checked = validateBudgetInput(draft);
    if (!checked.ok) {
      setErrors(checked.errors);
      setFormError(Object.values(checked.errors)[0] ?? 'Check the budget values.');
      return;
    }
    const result = saveBudget(delivery, draft, current.id);
    if (!result.ok) {
      setFormError(result.error);
      setErrors(result.errors ?? {});
      return;
    }
    commit(() => result.value);
    setEditOpen(false);
  };

  const submitPayment = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    const result = payCommittedAmount(delivery, payAmount, current.id);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    commit(() => result.value);
    setPayAmount('');
    setPayOpen(false);
  };

  return (
    <SurfaceSection>
      <SectionHeading
        aside={
          editable ? (
            <>
              {budget.committed > 0 && (
                <GhostButton
                  onClick={() => {
                    setPayAmount('');
                    setFormError('');
                    setPayOpen(true);
                  }}
                >
                  Record payment
                </GhostButton>
              )}
              <GhostButton onClick={startEdit}>Edit budget</GhostButton>
            </>
          ) : undefined
        }
      >
        Budget
      </SectionHeading>
      {hasState ? (
        <dl className="grid gap-2 text-[13px] sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Approved</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.budget, budget.currency)}</dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Spent</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.spent, budget.currency)}</dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Committed</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.committed, budget.currency)}</dd>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Remaining</dt>
            <dd>
              <Badge tone={summary.overrun ? 'orange' : 'green'}>
                <Wallet className="h-3 w-3" aria-hidden="true" />
                {formatMoney(summary.remaining, budget.currency)}
                {summary.overrun ? ' overrun' : ''}
              </Badge>
            </dd>
          </div>
        </dl>
      ) : (
        <p className="text-sm text-fg-2">No budget set.</p>
      )}
      <p className="text-xs text-fg-3">
        One currency per project. Remaining = approved − spent − outstanding commitments. A negative remaining is an overrun.
      </p>
      {!editable && (
        <ReadOnlyNote>
          {delivery.status === 'archived'
            ? 'Archived projects are read-only.'
            : delivery.status === 'accepted'
              ? 'Accepted projects keep budget figures read-only.'
              : 'You can read the budget but only the project lead can edit it.'}
        </ReadOnlyNote>
      )}

      <DialogShell
        open={editOpen}
        onOpenChange={setEditOpen}
        title="Project budget"
        description="Changing currency does not convert amounts."
      >
        <form onSubmit={submitBudget} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Currency" htmlFor="budget-currency" error={errors.currency}>
              <select
                id="budget-currency"
                className={selectClass}
                value={draft.currency}
                onChange={(event) => setDraft((d) => ({ ...d, currency: event.target.value as Currency }))}
              >
                <option value="USD">USD</option>
                <option value="IDR">IDR</option>
                <option value="SGD">SGD</option>
              </select>
            </Field>
            <Field label="Approved budget" htmlFor="budget-budget" error={errors.budget}>
              <input
                id="budget-budget"
                inputMode="decimal"
                className={inputClass}
                value={draft.budget}
                onChange={(event) => setDraft((d) => ({ ...d, budget: event.target.value }))}
              />
            </Field>
            <Field label="Paid to date" htmlFor="budget-spent" error={errors.spent}>
              <input
                id="budget-spent"
                inputMode="decimal"
                className={inputClass}
                value={draft.spent}
                onChange={(event) => setDraft((d) => ({ ...d, spent: event.target.value }))}
              />
            </Field>
            <Field label="Outstanding commitments" htmlFor="budget-committed" error={errors.committed}>
              <input
                id="budget-committed"
                inputMode="decimal"
                className={inputClass}
                value={draft.committed}
                onChange={(event) => setDraft((d) => ({ ...d, committed: event.target.value }))}
              />
            </Field>
          </div>
          <p className="text-xs text-fg-3">
            Record only unpaid commitments. Use Record payment when a bill is paid so spent and committed change together.
          </p>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setEditOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Save budget</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>

      <DialogShell
        open={payOpen}
        onOpenChange={setPayOpen}
        title="Record payment"
        description="This reduces outstanding commitments and adds to paid total in one step."
      >
        <form onSubmit={submitPayment} className="space-y-4" noValidate>
          <FormError>{formError}</FormError>
          <Field label="Payment amount" htmlFor="budget-payment" hint={`Outstanding commitments: ${formatMoney(budget.committed, budget.currency)}`}>
            <input
              id="budget-payment"
              inputMode="decimal"
              className={inputClass}
              value={payAmount}
              placeholder="0.00"
              onChange={(event) => setPayAmount(event.target.value)}
            />
          </Field>
          <ButtonRow className="justify-end">
            <SecondaryButton type="button" onClick={() => setPayOpen(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit">Confirm payment</PrimaryButton>
          </ButtonRow>
        </form>
      </DialogShell>
    </SurfaceSection>
  );
};
