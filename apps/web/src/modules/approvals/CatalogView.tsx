import React, { useMemo, useState } from 'react';
import { ChevronRight, CircleAlert, ShieldCheck } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { canViewProject } from '../../lib/permissions';
import { resolveApprovalRoute } from '../../data/dataSource';
import { createUniqueId } from '../../store/helpers';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { UserAvatar } from '../../components/ui/UserAvatar';
import {
  CATALOG_SERVICES,
  SERVICE_META,
  type RequestService,
  type SubmitRequestInput,
} from './requestsTypes';
import { ServiceIcon } from './requestVisuals';
import { useRequests } from './useRequests';
import { approvalCategoryForService } from './requestsModel';

const SERVICE_ORDER = CATALOG_SERVICES;

function titlePlaceholder(service: RequestService): string {
  if (service === 'work') return 'e.g., Review the launch checklist';
  if (service === 'purchase') return 'e.g., 27-inch monitor for QA';
  if (service === 'leave') return 'e.g., Annual leave — Dec 14–16';
  if (service === 'access') return 'e.g., GitHub repository access';
  return 'e.g., Bulk export is missing';
}

function consequenceText(
  service: RequestService,
  teamName: string,
  productName: string
): string {
  if (service === 'work') {
    return `Enters ${teamName || 'the team'} intake for triage. Acceptance creates one work item and keeps you as reporter; declining or marking duplicate creates no new work.`;
  }
  if (service === 'purchase') {
    return 'Your approver and Finance decide in Approvals. Approval opens one Operations fulfillment task; Submitted shows Approved and In progress until fulfillment is confirmed. You can’t approve your own request.';
  }
  if (service === 'leave') {
    return 'Your manager decides in Approvals. Approval resolves the request immediately and no work item is created.';
  }
  if (service === 'access') {
    return 'Your manager decides first, then approval routes to IT fulfillment. Approval does not grant technical access by itself.';
  }
  return `Records evidence in ${productName || 'Product'} Discovery. No work item or delivery promise is created on submit.`;
}

const ServiceRequestDialog: React.FC<{
  service: RequestService;
  onClose: () => void;
  onSubmitted: (id: string) => void;
}> = ({ service, onClose, onSubmitted }) => {
  const { currentUser, users, teams, projects, assets, spaces, getUserById } = useAchilles();
  const { ops, workTeams, enabled } = useRequests();
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [amount, setAmount] = useState('');
  const [teamId, setTeamId] = useState(() => {
    const focusProjectId = workTeams.focus?.startsWith('project:')
      ? workTeams.focus.slice(8)
      : null;
    const focused = projects.find((p) => p.id === focusProjectId);
    const owner = focused?.ownerTeamId
      ? teams.find((t) => t.id === focused.ownerTeamId)
      : undefined;
    const mine = teams.find(
      (t) => t.leadId === currentUser.id || t.memberIds.includes(currentUser.id)
    );
    return owner?.id ?? mine?.id ?? teams[0]?.id ?? '';
  });
  const [projectId, setProjectId] = useState('');
  const [productKey, setProductKey] = useState('');
  const [error, setError] = useState('');
  const [clientRequestId] = useState(() => createUniqueId('req-submit'));

  const visibleProjects = projects.filter(
    (project) =>
      project.status !== 'archived' && canViewProject(currentUser, project, teams)
  );
  const projectOptions: SelectOption[] = [
    { value: '', label: 'No project' },
    ...visibleProjects.map((project) => ({ value: project.id, label: project.name })),
  ];
  const teamOptions: SelectOption[] = teams.map((team) => ({
    value: team.id,
    label: team.name,
  }));
  const productContexts =
    workTeams.contexts.length > 0
      ? workTeams.contexts.map((context) => ({
          value: context.key,
          label: context.name,
        }))
      : visibleProjects.map((project) => ({
          value: `project:${project.id}`,
          label: project.name,
        }));
  const productDefault = productContexts[0]?.value ?? '';
  const selectedProduct = productContexts.find((o) => o.value === (productKey || productDefault));
  const selectedTeam = teams.find((team) => team.id === teamId);

  const previewChain = useMemo(() => {
    const category = approvalCategoryForService(service);
    if (!category) return [];
    const route = resolveApprovalRoute({
      requester: currentUser,
      category,
      users,
      teams,
      assets,
      spaces,
    });
    return route.chain.map((step, idx) => ({
      user: getUserById(step.approverId),
      roleLabel: step.roleLabel,
      stateLabel:
        idx === 0
          ? 'Submits'
          : idx === 1
            ? '1st approver'
            : idx === 2
              ? '2nd approver'
              : `Step ${idx}`,
    }));
  }, [service, currentUser, users, teams, assets, spaces, getUserById]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!enabled) {
      setError('Requests are read-only in this workspace.');
      return;
    }
    if (!title.trim()) {
      setError('Enter a title for the request.');
      return;
    }
    if (!summary.trim()) {
      setError('Add context for the reviewer.');
      return;
    }
    if (service === 'work' && !teamId) {
      setError('Choose a destination team for intake.');
      return;
    }
    if (service === 'feedback' && !selectedProduct) {
      setError('Choose a product for feedback.');
      return;
    }

    const input: SubmitRequestInput = {
      service,
      title,
      summary,
      amount: amount || undefined,
      projectId: projectId || null,
      teamId: service === 'work' ? teamId : null,
      clientRequestId,
    };
    if (service === 'feedback' && selectedProduct) {
      if (selectedProduct.value.startsWith('project:')) {
        input.projectId = selectedProduct.value.slice(8);
        input.productKey = null;
      } else {
        input.projectId = null;
        input.productKey = selectedProduct.value;
      }
      input.productLabel = selectedProduct.label;
    }
    const result = ops.submitService(input);
    if (!result.ok || !result.requestId) {
      setError(result.error ?? 'The request could not be submitted.');
      return;
    }
    onSubmitted(result.requestId);
    onClose();
  };

  const label = SERVICE_META[service].label;
  const amountLabel =
    service === 'leave' ? 'Dates / duration (optional)' : 'Amount / scope (optional)';

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-w-lg p-0 overflow-hidden flex flex-col max-h-[85vh]"
        showCloseButton={false}
      >
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="flex min-w-0 items-start gap-3">
              <ServiceIcon service={service} size="lg" />
              <div className="min-w-0">
                <DialogTitle>{label}</DialogTitle>
                <DialogDescription className="mt-0.5">
                  {SERVICE_META[service].description}
                </DialogDescription>
              </div>
            </div>
            <DialogClose />
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-5">
            <div className="space-y-1.5">
              <label htmlFor="request-title" className="block text-xs font-medium text-foreground">
                Title
              </label>
              <input
                id="request-title"
                type="text"
                autoFocus
                required
                maxLength={160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={titlePlaceholder(service)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </div>

            {service === 'work' && (
              <div className="space-y-1.5">
                <label htmlFor="request-team" className="block text-xs font-medium text-foreground">
                  Destination team
                </label>
                <Select
                  id="request-team"
                  value={teamId}
                  onValueChange={setTeamId}
                  options={teamOptions}
                  aria-label="Destination team"
                  className="w-full"
                />
              </div>
            )}

            {service === 'feedback' ? (
              <div className="space-y-1.5">
                <label htmlFor="request-product" className="block text-xs font-medium text-foreground">
                  Product
                </label>
                {productContexts.length > 0 ? (
                  <Select
                    id="request-product"
                    value={selectedProduct?.value ?? productDefault}
                    onValueChange={setProductKey}
                    options={productContexts}
                    aria-label="Product"
                    className="w-full"
                  />
                ) : (
                  <p className="text-xs text-fg-3">No product catalog is available to receive feedback.</p>
                )}
              </div>
            ) : service !== 'leave' ? (
              <div className="space-y-1.5">
                <label htmlFor="request-project" className="block text-xs font-medium text-foreground">
                  Project
                </label>
                <Select
                  id="request-project"
                  value={projectId}
                  onValueChange={setProjectId}
                  options={projectOptions}
                  aria-label="Project"
                  className="w-full"
                />
              </div>
            ) : null}

            {(service === 'purchase' || service === 'leave' || service === 'access') && (
              <div className="space-y-1.5">
                <label htmlFor="request-amount" className="block text-xs font-medium text-foreground">
                  {amountLabel}
                </label>
                <input
                  id="request-amount"
                  type="text"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder={service === 'leave' ? 'e.g., Dec 14–16 · 3 days' : 'e.g., $450'}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="request-details" className="block text-xs font-medium text-foreground">
                Details
              </label>
              <textarea
                id="request-details"
                required
                rows={3}
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="Add context, scope, or supporting evidence for the reviewer"
                className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-2.5 rounded-lg bg-muted/35 p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                Destination and outcome
              </div>
              <p className="text-xs leading-relaxed text-fg-2">
                {consequenceText(service, selectedTeam?.name ?? '', selectedProduct?.label ?? '')}
              </p>
              {previewChain.length > 0 && (
                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-fg-3">
                    Approval chain preview
                  </p>
                  {previewChain.map((step, idx) => (
                    <div key={`${step.user.id}-${idx}`} className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex min-w-0 items-center gap-2">
                        <UserAvatar user={step.user} size="xs" />
                        <span className="truncate font-medium text-foreground">{step.user.name}</span>
                        <span className="truncate text-fg-3">· {step.roleLabel}</span>
                      </span>
                      <span className="shrink-0 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-fg-3">
                        {step.stateLabel}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-fg-3">Demo form · Use sample data only.</p>
            </div>

            {error && (
              <p
                role="alert"
                className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {error}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!enabled}>
              Submit request
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export const CatalogView: React.FC<{
  onSubmitted: (id: string) => void;
}> = ({ onSubmitted }) => {
  const [openService, setOpenService] = useState<RequestService | null>(null);
  const { enabled } = useRequests();
  return (
    <section className="h-full overflow-y-auto px-4 py-5 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <div className="mb-3">
          <h2 className="text-[13px] font-semibold text-foreground">Request catalog</h2>
          <p className="mt-1 text-[13px] text-fg-3">
            Choose a service to review its destination and consequences before you submit.
          </p>
          {!enabled && (
            <p className="mt-2 text-xs text-fg-3">Requests are read-only in this workspace.</p>
          )}
        </div>
        <ul className="divide-y divide-border border-y border-border">
          {SERVICE_ORDER.map((service) => {
            const meta = SERVICE_META[service];
            return (
              <li key={service}>
                <button
                  type="button"
                  onClick={() => setOpenService(service)}
                  className="group flex w-full items-center gap-3 py-3.5 text-left transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset cursor-pointer"
                >
                  <ServiceIcon service={service} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-foreground">
                      {meta.label}
                    </span>
                    <span className="mt-0.5 block text-[13px] text-fg-3">
                      {meta.description}
                    </span>
                  </span>
                  <ChevronRight
                    className="h-4 w-4 shrink-0 text-fg-3 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {openService && (
        <ServiceRequestDialog
          key={openService}
          service={openService}
          onClose={() => setOpenService(null)}
          onSubmitted={onSubmitted}
        />
      )}
    </section>
  );
};
