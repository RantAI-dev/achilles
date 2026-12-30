import { useVersionAtOpen } from '../heldVersion';
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import {
  createWorkDeliveryClient,
  type RecordBudgetPayment,
  type UpsertBudget,
} from '../../../../api/clients/work/delivery';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { formatMutationError, isApiError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { readable, useLiveRefresh } from '../liveRefresh';
import {
  formatMoney,
  moneyFromInput,
  moneyToInput,
  useDeliveryActor,
  useOperationKey,
  useServerMutation,
} from './logic';
import {
  Badge,
  Field,
  FormError,
  Loading,
  QueryError,
  ReadOnlyNote,
  Section,
  inputClass,
  selectClass,
} from './ui';

const CURRENCIES = ['USD', 'IDR', 'SGD', 'EUR', 'GBP'];

function toMoney(amount: number, currency: string): { amount: number; currency: string } {
  return { amount, currency };
}

export function ControlsBudget({ project }: { project: WorkProject }) {
  const { scope } = useServerNavigation();
  const cache = useWorkQueryClient();
  const live = useLiveRefresh('page', cache);
  const client = createWorkDeliveryClient(useFeatureTransport('tasks'));
  const actor = useDeliveryActor(project);
  const canRead = !actor.isGuest && (project.budgetAccess === 'read' || project.budgetAccess === 'manage');
  const canManage = !actor.isGuest && project.budgetAccess === 'manage' && project.state === 'active';

  const budgetQuery = useQuery({
    ...live,
    queryKey: ['work', scope, 'budget', project.id],
    queryFn: ({ signal }) => client.getBudget(project.id, signal),
    enabled: canRead,
    retry: false,
  }, cache);

  const [editOpen, setEditOpen] = useState(false);
  const [currency, setCurrency] = useState('USD');
  const [approved, setApproved] = useState('0');
  const [spent, setSpent] = useState('0');
  const [committed, setCommitted] = useState('0');
  const [budgetError, setBudgetError] = useState('');
  const [payOpen, setPayOpen] = useState(false);
  const [payment, setPayment] = useState('');
  const [payError, setPayError] = useState('');
  const budgetKey = useOperationKey();
  const paymentKey = useOperationKey();

  const readVersion = budgetQuery.data?.version ?? 0;
  const [editVersion, retakeEdit] = useVersionAtOpen(editOpen, readVersion);
  const [payVersion, retakePay] = useVersionAtOpen(payOpen, readVersion);
  const budgetMutation = useServerMutation(
    (body: UpsertBudget) => client.upsertBudget(project.id, body),
    {
      onConflict() {
        retakeEdit();
      },
      onSuccess() {
        budgetKey.clear();
        setEditOpen(false);
        setBudgetError('');
      },
    },
  );
  const paymentMutation = useServerMutation(
    (vars: { body: RecordBudgetPayment; key: string }) =>
      client.recordBudgetPayment(project.id, vars.body, vars.key),
    {
      onConflict() {
        retakePay();
      },
      onSuccess() {
        paymentKey.clear();
        setPayOpen(false);
        setPayment('');
        setPayError('');
      },
    },
  );

  if (!canRead) {
    return (
      <Section title="Budget">
        <ReadOnlyNote>
          Budget details are restricted to people with explicit Finance access. Amounts, currency and commitments are hidden.
        </ReadOnlyNote>
      </Section>
    );
  }

  // A 404 on a budget already read is access taken away, not a budget never set.
  const missing = isApiError(budgetQuery.error, 'not_found') && budgetQuery.data === undefined;
  const budget = readable(budgetQuery) ?? null;
  const overrun = budget?.isOverrun ?? false;

  function startEdit() {
    budgetKey.clear();
    setCurrency(budget?.budget.currency ?? 'USD');
    setApproved(budget ? moneyToInput(budget.budget.amount) : '0');
    setSpent(budget ? moneyToInput(budget.spent.amount) : '0');
    setCommitted(budget ? moneyToInput(budget.committed.amount) : '0');
    setBudgetError('');
    setEditOpen(true);
  }

  function submitBudget(event: FormEvent) {
    event.preventDefault();
    if (budgetMutation.mutation.isPending) return;
    const approvedMoney = moneyFromInput(approved);
    const spentMoney = moneyFromInput(spent);
    const committedMoney = moneyFromInput(committed);
    if (approvedMoney.error) { setBudgetError(`Approved budget: ${approvedMoney.error}`); return; }
    if (spentMoney.error) { setBudgetError(`Spent: ${spentMoney.error}`); return; }
    if (committedMoney.error) { setBudgetError(`Committed: ${committedMoney.error}`); return; }
    if (!/^[A-Z]{3}$/.test(currency)) { setBudgetError('Choose a three-letter currency code.'); return; }
    const body: UpsertBudget = {
      expectedVersion: editVersion,
      budget: toMoney(approvedMoney.amount!, currency),
      spent: toMoney(spentMoney.amount!, currency),
      committed: toMoney(committedMoney.amount!, currency),
    };
    void budgetMutation.run(body);
  }

  function startPayment() {
    paymentKey.clear();
    setPayment('');
    setPayError('');
    setPayOpen(true);
  }

  function submitPayment(event: FormEvent) {
    event.preventDefault();
    if (!budget || paymentMutation.mutation.isPending) return;
    const parsed = moneyFromInput(payment);
    if (parsed.error) { setPayError(parsed.error); return; }
    if (!parsed.amount || parsed.amount <= 0) { setPayError('Payment amount must be greater than zero.'); return; }
    if (parsed.amount > budget.committed.amount) {
      setPayError('Payment amount cannot exceed outstanding commitments.');
      return;
    }
    const body: RecordBudgetPayment = {
      expectedVersion: payVersion,
      payment: toMoney(parsed.amount, budget.committed.currency),
    };
    void paymentMutation.run({ body, key: paymentKey.keyFor(JSON.stringify(body)) });
  }

  return (
    <Section
      title="Budget"
      aside={canManage && budget && !editOpen ? (
        <>
          {budget.committed.amount > 0 && !payOpen && (
            <Button size="sm" variant="ghost" onClick={startPayment}>Record payment</Button>
          )}
          <Button size="sm" variant="outline" onClick={startEdit}>Edit budget</Button>
        </>
      ) : canManage && !budget && !editOpen && (budgetQuery.isSuccess || missing) ? (
        <Button size="sm" variant="outline" onClick={startEdit}>Set budget</Button>
      ) : undefined}
    >
      {budgetQuery.isPending && <Loading>Loading budget…</Loading>}
      {budgetQuery.isError && !missing && (
        <QueryError error={budgetQuery.error} retry={() => budgetQuery.refetch()} />
      )}
      {(budgetQuery.isSuccess || missing) && !budget && (
        <p className="text-sm text-fg-2">No budget set.</p>
      )}
      {budget && (
        <dl className="grid gap-2 text-[13px] sm:grid-cols-2">
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Approved</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.budget)}</dd>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Spent</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.spent)}</dd>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Committed</dt>
            <dd className="tabular-nums text-foreground">{formatMoney(budget.committed)}</dd>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
            <dt className="text-fg-3">Remaining</dt>
            <dd className="inline-flex flex-wrap items-center gap-1.5">
              <Badge tone={overrun ? 'orange' : 'green'}>
                <Wallet className="h-3 w-3" aria-hidden="true" />
                <span className="tabular-nums">{formatMoney(budget.remaining)}</span>
              </Badge>
              {overrun && <span className="text-xs text-amber-700 dark:text-amber-300">Overrun</span>}
            </dd>
          </div>
        </dl>
      )}
      <p className="text-xs text-fg-3">
        Remaining is the approved budget minus what is spent and committed.
      </p>

      {editOpen && (
        <form aria-label={budget ? 'Edit budget' : 'Set budget'} onSubmit={submitBudget} noValidate
          className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">{budget ? 'Edit budget' : 'Set budget'}</h3>
          <FormError>{budgetError || (budgetMutation.mutation.isError ? formatMutationError(budgetMutation.mutation.error) : '')}</FormError>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Currency" htmlFor="budget-currency">
              <select id="budget-currency" className={selectClass} value={currency} disabled={Boolean(budget)}
                onChange={event => setCurrency(event.target.value)}>
                {[...new Set([...CURRENCIES, ...(budget ? [budget.budget.currency] : [])])].map(code => (
                  <option key={code} value={code}>{code}</option>
                ))}
              </select>
            </Field>
            <Field label="Approved budget" htmlFor="budget-approved">
              <input id="budget-approved" inputMode="decimal" className={inputClass} value={approved}
                onChange={event => setApproved(event.target.value)} />
            </Field>
            <Field label="Spent" htmlFor="budget-spent">
              <input id="budget-spent" inputMode="decimal" className={inputClass} value={spent}
                onChange={event => setSpent(event.target.value)} />
            </Field>
            <Field label="Committed" htmlFor="budget-committed">
              <input id="budget-committed" inputMode="decimal" className={inputClass} value={committed}
                onChange={event => setCommitted(event.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={budgetMutation.mutation.isPending}>
              {budgetMutation.mutation.isPending ? 'Saving…' : 'Save budget'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={budgetMutation.mutation.isPending}
              onClick={() => { budgetKey.clear(); setEditOpen(false); setBudgetError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      {payOpen && budget && (
        <form aria-label="Record payment" onSubmit={submitPayment} noValidate
          className="space-y-3 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">Record payment</h3>
          <FormError>{payError || (paymentMutation.mutation.isError ? formatMutationError(paymentMutation.mutation.error) : '')}</FormError>
          <Field label="Payment amount" htmlFor="budget-payment"
            hint={`Outstanding commitments: ${formatMoney(budget.committed)}. Recording a payment reduces commitments and increases spent together.`}>
            <input id="budget-payment" inputMode="decimal" className={inputClass} value={payment}
              onChange={event => setPayment(event.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={paymentMutation.mutation.isPending}>
              {paymentMutation.mutation.isPending ? 'Saving…' : 'Confirm payment'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={paymentMutation.mutation.isPending}
              onClick={() => { paymentKey.clear(); setPayOpen(false); setPayError(''); }}>Cancel</Button>
          </div>
        </form>
      )}

      {!canManage && (
        <ReadOnlyNote>
          {project.state === 'archived'
            ? 'Archived projects keep budget figures read-only.'
            : project.state === 'closed'
              ? 'Accepted projects keep budget figures read-only until reopened.'
              : 'You can view the budget, but only someone with manage Finance access can edit it.'}
        </ReadOnlyNote>
      )}
    </Section>
  );
}
