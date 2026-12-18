import React, { useEffect, useMemo, useState } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import type { UserProfile } from '../../../../types/achilles';
import { parseAmountInput, validateCurrency } from '../budget';
import { addCalendarDays, dateError, formatDate, todayOr } from '../dates';
import { initialDeliveryForNewProject } from '../defaults';
import { personaKeyFor, useDeliveryStore } from '../store';
import { buildTemplatePlan, TEMPLATE_OPTIONS } from '../templates';
import type { Currency, ProjectTemplateId } from '../types';
import type { DeliverySurfaceProps } from '../../workSurface';
import {
  DialogShell,
  Field,
  FormError,
  inputClass,
  selectClass,
  textareaClass,
  PrimaryButton,
  SecondaryButton,
  ButtonRow,
} from './shared';

interface NewProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  surface: DeliverySurfaceProps;
}

interface Draft {
  name: string;
  key: string;
  template: ProjectTemplateId;
  leadId: string;
  targetDate: string;
  brief: string;
  currency: Currency;
  budget: string;
  products: string[];
}

function initialDraft(today: string, leadId: string, products: string[]): Draft {
  return {
    name: '',
    key: '',
    template: 'blank',
    leadId,
    targetDate: addCalendarDays(today, 14),
    brief: '',
    currency: 'USD',
    budget: '',
    products,
  };
}

export const NewProjectDialog: React.FC<NewProjectDialogProps> = ({ open, onOpenChange, surface }) => {
  const { createProject, currentUser, users, organization, showToast } = useAchilles();
  const setDelivery = useDeliveryStore((state) => state.setDelivery);
  const enqueueTemplate = useDeliveryStore((state) => state.enqueueTemplate);
  const enqueueProjectUpdate = useDeliveryStore((state) => state.enqueueProjectUpdate);
  const today = todayOr();
  const personaKey = personaKeyFor(organization.id, currentUser.id);

  const productContexts = useMemo(
    () =>
      surface.teams.contexts.filter(
        (context) => context.key.startsWith('product:') && !context.archived
      ),
    [surface.teams.contexts]
  );
  const focusProduct =
    surface.teams.focus && surface.teams.focus.startsWith('product:') ? surface.teams.focus : null;

  const [draft, setDraft] = useState<Draft>(() =>
    initialDraft(today, currentUser.id, focusProduct ? [focusProduct] : [])
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setFormError('');
    setCreatedProjectId(null);
    setDraft((prev) => ({
      ...prev,
      leadId: prev.leadId || currentUser.id,
      products: prev.products.filter((key) => productContexts.some((c) => c.key === key)),
    }));
  }, [open, currentUser.id]);

  const assignableUsers = users.filter((user) => user.orgRole !== 'guest');
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));
  const templatePlan = useMemo(
    () => (draft.template === 'blank' ? null : buildTemplatePlan(draft.template, draft.targetDate, 'preview')),
    [draft.template, draft.targetDate]
  );
  const leadName = users.find((user) => user.id === draft.leadId)?.name ?? currentUser.name;
  const relativeOffset = (dueDate: string) => {
    if (!draft.targetDate || !dueDate) return '';
    const target = Date.parse(`${draft.targetDate}T00:00:00Z`);
    const due = Date.parse(`${dueDate}T00:00:00Z`);
    if (!Number.isFinite(target) || !Number.isFinite(due)) return '';
    const days = Math.round((due - target) / 86_400_000);
    return days === 0 ? 'D' : `D${days > 0 ? '+' : ''}${days}`;
  };

  const toggleProduct = (key: string) =>
    setDraft((prev) => ({
      ...prev,
      products: prev.products.includes(key)
        ? prev.products.filter((candidate) => candidate !== key)
        : [...prev.products, key],
    }));

  const syncProducts = (projectId: string): string[] => {
    const failures: string[] = [];
    for (const key of draft.products) {
      if (!key.startsWith('product:')) continue;
      const productKey = key as `product:${string}`;
      const existing = surface.teams.productProjects(productKey);
      if (existing.includes(projectId)) continue;
      const error = surface.teams.updateProductProjects(productKey, [...existing, projectId]);
      if (error) {
        const name = productContexts.find((c) => c.key === key)?.name ?? key;
        failures.push(`${name}: ${error}`);
      }
    }
    return failures;
  };

  const pendingLink = React.useRef<string | null>(null);
  useEffect(() => {
    // WorkTeams validates associations against the visible projects from this render.
    if (!open || !createdProjectId || pendingLink.current !== createdProjectId) return;
    pendingLink.current = null;
    finishLinks(createdProjectId);
  });

  function finishLinks(id: string) {
    const failures = syncProducts(id);
    if (failures.length) {
      setFormError(`The project exists, but product links could not be saved. ${failures.join(' ')}`);
      return;
    }
    showToast('Project ready', 'Product links saved.', 'success');
    onOpenChange(false);
    setDraft(initialDraft(today, currentUser.id, focusProduct ? [focusProduct] : []));
    surface.open({ kind: 'project', id, tab: 'overview' });
  }

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    setErrors({});
    const nextErrors: Record<string, string> = {};
    if (createdProjectId) {
      finishLinks(createdProjectId);
      return;
    }

    const name = draft.name.trim();
    if (!name) nextErrors.name = 'Enter a project name.';
    else if (name.length > 120) nextErrors.name = 'Keep the project name under 120 characters.';
    if (draft.key.trim() && !/^[A-Za-z0-9]{2,5}$/.test(draft.key.trim())) {
      nextErrors.key = 'Use 2 to 5 letters or numbers for the project key.';
    }
    const targetErr = dateError(draft.targetDate, 'Target date');
    if (targetErr) nextErrors.targetDate = targetErr;
    if (!validateCurrency(draft.currency)) nextErrors.currency = 'Choose USD, IDR or SGD.';
    let budgetValue = 0;
    if (draft.budget.trim()) {
      const parsed = parseAmountInput(draft.budget);
      if (parsed.error) nextErrors.budget = parsed.error;
      else budgetValue = (parsed.cents ?? 0) / 100;
    }
    if (draft.brief.trim().length > 1000) nextErrors.brief = 'Keep the brief under 1000 characters.';
    if (!assignableUsers.some((user) => user.id === draft.leadId)) {
      nextErrors.leadId = 'Choose an available project lead.';
    }
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      setFormError('Check the highlighted fields and try again.');
      return;
    }

    const created = createProject({
      name,
      key: draft.key.trim() || undefined,
      description: draft.brief.trim() || undefined,
    });
    if (!created) {
      setFormError('The project could not be created. Check your permissions and try again.');
      return;
    }
    setDelivery(
      personaKey,
      created.id,
      initialDeliveryForNewProject({
        projectId: created.id,
        projectKey: created.key,
        leadId: draft.leadId,
        targetDate: draft.targetDate,
        template: draft.template,
        brief: draft.brief.trim(),
        today,
        budget: { currency: draft.currency, budget: budgetValue, spent: 0, committed: 0 },
      })
    );
    if (draft.leadId !== currentUser.id) {
      enqueueProjectUpdate(personaKey, created.id, { leadId: draft.leadId });
    }
    const plan = buildTemplatePlan(draft.template, draft.targetDate, created.id);
    if (plan.specs.length) enqueueTemplate(personaKey, created.id, plan);

    if (draft.products.length) {
      pendingLink.current = created.id;
      setCreatedProjectId(created.id);
      return;
    }
    showToast('Project created', `"${created.name}" (${created.key}) is ready.`, 'success');
    onOpenChange(false);
    setDraft(initialDraft(today, currentUser.id, focusProduct ? [focusProduct] : []));
    surface.open({ kind: 'project', id: created.id, tab: 'overview' });
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title="New project"
      description="Create an independent project or link it to one or more products."
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <FormError>{formError}</FormError>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Project name" htmlFor="new-project-name" error={errors.name} className="sm:col-span-2">
            <input
              id="new-project-name"
              className={inputClass}
              value={draft.name}
              maxLength={120}
              placeholder="Give this project a name"
              onChange={(event) => set('name', event.target.value)}
            />
          </Field>
          <Field label="Key" htmlFor="new-project-key" hint="Optional, 2–5 letters or numbers." error={errors.key}>
            <input
              id="new-project-key"
              className={inputClass}
              value={draft.key}
              maxLength={5}
              placeholder="e.g. CMP"
              onChange={(event) => set('key', event.target.value)}
            />
          </Field>
          <Field label="Start from" htmlFor="new-project-template">
            <select
              id="new-project-template"
              className={selectClass}
              value={draft.template}
              onChange={(event) => set('template', event.target.value as ProjectTemplateId)}
            >
              {TEMPLATE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Project lead" htmlFor="new-project-lead" error={errors.leadId}>
            <select
              id="new-project-lead"
              className={selectClass}
              value={draft.leadId}
              onChange={(event) => set('leadId', event.target.value)}
            >
              {assignableUsers.map((user: UserProfile) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Target date" htmlFor="new-project-target" error={errors.targetDate} hint={formatDate(draft.targetDate)}>
            <input
              id="new-project-target"
              type="date"
              className={inputClass}
              value={draft.targetDate}
              onChange={(event) => set('targetDate', event.target.value)}
            />
          </Field>
          <Field label="Brief" htmlFor="new-project-brief" error={errors.brief} className="sm:col-span-2">
            <textarea
              id="new-project-brief"
              className={textareaClass}
              value={draft.brief}
              maxLength={1000}
              placeholder="What should this project achieve?"
              onChange={(event) => set('brief', event.target.value)}
            />
          </Field>
          <Field label="Currency" htmlFor="new-project-currency" error={errors.currency}>
            <select
              id="new-project-currency"
              className={selectClass}
              value={draft.currency}
              onChange={(event) => set('currency', event.target.value as Currency)}
            >
              <option value="USD">USD</option>
              <option value="IDR">IDR</option>
              <option value="SGD">SGD</option>
            </select>
          </Field>
          <Field label="Approved budget" htmlFor="new-project-budget" hint="Optional. You can add spend and commitments later." error={errors.budget}>
            <input
              id="new-project-budget"
              inputMode="decimal"
              className={inputClass}
              value={draft.budget}
              placeholder="0.00"
              onChange={(event) => set('budget', event.target.value)}
            />
          </Field>
        </div>

        {templatePlan && templatePlan.specs.length > 0 && (
          <div className="rounded-md border border-border px-3 py-2">
            <p className="text-xs font-medium text-foreground">
              Template preview · PIC {leadName} · target {formatDate(draft.targetDate)}
            </p>
            <ul className="mt-1.5 space-y-1 text-xs text-fg-2">
              {templatePlan.specs.map((spec) => (
                <li key={spec.specId} className="flex flex-wrap items-center gap-x-2">
                  <span className="min-w-0 flex-1 truncate">{spec.title}</span>
                  <span className="text-fg-3">{spec.teamSpec}</span>
                  <span className="tabular-nums text-fg-3">
                    {relativeOffset(spec.dueDate ?? draft.targetDate)} · {formatDate(spec.dueDate)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-xs text-fg-3">
              Dates are calendar-day offsets from the project target and become actionable work when you create the project.
            </p>
          </div>
        )}

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-fg-2">Products · optional</legend>
          <p className="text-xs text-fg-3">Leave all unchecked for an independent project. You can refine scope later.</p>
          {productContexts.length === 0 ? (
            <p className="text-xs text-fg-3">No products are available. Create an independent project now.</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {productContexts.map((context) => {
                const checked = draft.products.includes(context.key);
                return (
                  <label
                    key={context.key}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-hover"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleProduct(context.key)}
                      className="h-4 w-4 accent-[var(--primary)]"
                    />
                    <span className="truncate">{context.name}</span>
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>

        <ButtonRow className="justify-end pt-2">
          <SecondaryButton type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit">{createdProjectId ? 'Retry product links' : 'Create project'}</PrimaryButton>
        </ButtonRow>
      </form>
    </DialogShell>
  );
};
