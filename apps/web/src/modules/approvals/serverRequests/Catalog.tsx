import React, { useMemo, useState } from 'react';
import { ChevronRight, ShieldCheck } from 'lucide-react';
import type { NewServiceRequest, WorkRequest } from '../../../api/clients/work/delivery';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Select, type SelectOption } from '../../../components/ui/select';
import { useRequestAction } from './useRequestAction';
import { useRequestClients, type RequestContextsState, type RequestDirectoryState } from './data';
import { Alert, ServiceIcon } from './shared';
import {
  CATALOG_SERVICES,
  PRIORITY_OPTIONS,
  SERVICE_META,
  normalizePriority,
  type RequestService,
} from './model';
import type { ActorInfo } from './permissions';

function titlePlaceholder(service: RequestService): string {
  if (service === 'work') return 'e.g., Review the launch checklist';
  if (service === 'purchase') return 'e.g., 27-inch monitor for QA';
  if (service === 'leave') return 'e.g., Annual leave — Dec 14–16';
  if (service === 'access') return 'e.g., GitHub repository access';
  return 'e.g., Bulk export is missing';
}

function outcomeText(service: RequestService, productName: string): string {
  if (service === 'work') {
    return 'Enters team intake for triage. Acceptance creates one work item and keeps you as reporter; declining or marking duplicate creates no new work item.';
  }
  if (service === 'purchase') {
    return 'Finance decides. Approval opens one Operations fulfillment task; Submitted shows Approved and Pending fulfillment until the task is resolved. You can’t approve your own request.';
  }
  if (service === 'leave') {
    return 'Your manager decides. Approval resolves the request immediately and no work item or delivery task is created.';
  }
  if (service === 'access') {
    return 'Your manager decides first, then approval routes to IT fulfillment. Approval does not grant technical access by itself.';
  }
  return `Records evidence in ${productName || 'Product'} Discovery. No work item or delivery promise is created.`;
}

const ServiceRequestDialog: React.FC<{
  service: RequestService;
  actor: ActorInfo;
  directory: RequestDirectoryState;
  contexts: RequestContextsState;
  onClose: () => void;
  onCreated: (request: WorkRequest) => void;
}> = ({ service, actor, directory, contexts, onClose, onCreated }) => {
  const { delivery } = useRequestClients();
  const action = useRequestAction();
  const meta = SERVICE_META[service];
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [amount, setAmount] = useState('');
  const [dates, setDates] = useState('');
  const [system, setSystem] = useState('');
  const [productChoice, setProductChoice] = useState('');
  const [projectId, setProjectId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [priority, setPriority] = useState('medium');
  const [approverId, setApproverId] = useState('');
  const [localError, setLocalError] = useState('');

  const activeProducts = useMemo(
    () => contexts.products.filter((product) => !product.isArchived),
    [contexts.products],
  );
  const effectiveProductId = productChoice || activeProducts[0]?.id || '';
  const selectedProduct = activeProducts.find((product) => product.id === effectiveProductId);

  const approverOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [{
      value: '',
      label: 'No specific approver — team leads or admins',
    }];
    const seen = new Set<string>();
    for (const entry of directory.entries) {
      if (entry.role === 'guest' || entry.id === actor.id || seen.has(entry.id)) continue;
      seen.add(entry.id);
      options.push({ value: entry.id, label: entry.displayName });
    }
    return options;
  }, [actor.id, directory.entries]);
  const selectedApprover = approverOptions.find((option) => option.value === approverId);
  const approverName = approverId && selectedApprover ? selectedApprover.label : '';

  const projectOptions: SelectOption[] = useMemo(() => [
    { value: '', label: 'No project' },
    ...contexts.projects
      .filter((project) => project.state !== 'archived')
      .map((project) => ({ value: project.id, label: project.name })),
  ], [contexts.projects]);

  const teamOptions: SelectOption[] = useMemo(() => [{
    value: '',
    label: service === 'work' ? 'General triage (no team)' : 'No specific team (admins)',
  }, ...contexts.teams.map((team) => ({ value: team.id, label: team.name }))], [contexts.teams, service]);
  const selectedTeam = contexts.teams.find((team) => team.id === teamId);

  const routingDestination = (): string => {
    if (service === 'work') {
      return selectedTeam ? selectedTeam.name : 'General triage (no team)';
    }
    if (service === 'feedback') {
      return `${selectedProduct?.name || 'Product'} Discovery`;
    }
    return service === 'purchase' ? 'Finance approval' : 'Manager approval';
  };
  const routingApproverText = (): string => {
    if (service === 'work') return 'Team intake reviewers';
    if (service === 'feedback') return 'None — evidence goes to Product Discovery';
    if (approverName) return approverName;
    return selectedTeam ? `${selectedTeam.name} lead or admins` : 'Organization admins';
  };
  const productName = service === 'feedback' ? (selectedProduct?.name ?? '') : '';

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    action.clearError();
    setLocalError('');
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setLocalError('Enter a title for the request.');
      return;
    }
    if (trimmedTitle.length > 160) {
      setLocalError('Use 1 to 160 characters for the title.');
      return;
    }
    if (details.length > 4000) {
      setLocalError('Keep details under 4,000 characters.');
      return;
    }
    if (approverId && approverId === actor.id) {
      setLocalError('You can’t approve your own request. Choose another approver.');
      return;
    }
    if (service === 'feedback' && !selectedProduct) {
      setLocalError('Choose a product for feedback.');
      return;
    }
    if (!meta.apiServiceId) {
      setLocalError('This service is not configured.');
      return;
    }
    const answers: Record<string, unknown> = {};
    if (service === 'purchase' && amount.trim()) answers.amount = amount.trim();
    if (service === 'leave' && dates.trim()) answers.dates = dates.trim();
    if (service === 'access' && system.trim()) answers.system = system.trim();
    if (service === 'feedback' && selectedProduct) {
      answers.productId = selectedProduct.id;
      answers.productName = selectedProduct.name;
    }
    const body: NewServiceRequest = {
      serviceId: meta.apiServiceId,
      formVersion: 1,
      title: trimmedTitle,
      description: details.trim(),
      answers,
      projectId: service === 'leave' || service === 'feedback' ? null : (projectId || null),
      destinationTeamId: service === 'feedback' ? null : (teamId || null),
      priority,
      sourceKind: null,
      sourceId: null,
      approvers: service === 'purchase' || service === 'leave' || service === 'access'
        ? (approverId ? [{ name: meta.stepName ?? 'Approval', approverId, teamId: null }] : null)
        : null,
    };
    const signature = JSON.stringify({ op: 'create', body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.createRequest(body, { idempotencyKey }),
      onSuccess: (created) => {
        onCreated(created);
        onClose();
      },
      fallback: 'The request could not be submitted.',
    });
  };

  const error = localError || action.error;
  const showProject = service === 'work' || service === 'purchase' || service === 'access';
  const showTeam = service !== 'feedback';

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col overflow-hidden p-0" showCloseButton={false}>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="flex min-w-0 items-start gap-3">
              <ServiceIcon serviceId={meta.apiServiceId ?? ''} size="lg" />
              <div className="min-w-0">
                <DialogTitle>{meta.label}</DialogTitle>
                <DialogDescription className="mt-0.5">{meta.description}</DialogDescription>
              </div>
            </div>
            <DialogClose />
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-5">
            <div className="space-y-1.5">
              <label htmlFor="request-title" className="block text-xs font-medium text-foreground">Title</label>
              <input
                id="request-title"
                type="text"
                autoFocus
                maxLength={160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={titlePlaceholder(service)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
              />
            </div>

            {service === 'feedback' ? (
              <div className="space-y-1.5">
                <label htmlFor="request-product" className="block text-xs font-medium text-foreground">Product</label>
                {contexts.productsLoading ? (
                  <p className="text-xs text-fg-3" role="status">Loading products…</p>
                ) : contexts.productsFailed ? (
                  <div className="space-y-2">
                    <Alert>Products could not be loaded.</Alert>
                    <Button type="button" variant="outline" size="sm" onClick={contexts.retryProducts} className="max-sm:min-h-11">
                      Retry
                    </Button>
                  </div>
                ) : activeProducts.length > 0 ? (
                  <Select
                    id="request-product"
                    value={effectiveProductId}
                    onValueChange={setProductChoice}
                    options={activeProducts.map((product) => ({ value: product.id, label: product.name }))}
                    aria-label="Product"
                    className="w-full max-sm:min-h-11"
                  />
                ) : (
                  <p className="text-xs text-fg-3">No product is available to receive feedback.</p>
                )}
              </div>
            ) : null}

            {showProject && (
              <div className="space-y-1.5">
                <label htmlFor="request-project" className="block text-xs font-medium text-foreground">Project</label>
                <Select
                  id="request-project"
                  value={projectId}
                  onValueChange={setProjectId}
                  options={projectOptions}
                  aria-label="Project"
                  className="w-full max-sm:min-h-11"
                />
                {contexts.failed && (
                  <p className="text-[11px] text-fg-3">
                    Projects could not be loaded. <button type="button" className="underline" onClick={contexts.retry}>Retry</button>
                  </p>
                )}
              </div>
            )}

            {showTeam && (
              <div className="space-y-1.5">
                <label htmlFor="request-team" className="block text-xs font-medium text-foreground">
                  {service === 'work' ? 'Destination team' : 'Approval team (optional)'}
                </label>
                <Select
                  id="request-team"
                  value={teamId}
                  onValueChange={setTeamId}
                  options={teamOptions}
                  aria-label={service === 'work' ? 'Destination team' : 'Approval team'}
                  className="w-full max-sm:min-h-11"
                />
              </div>
            )}

            {(service === 'purchase' || service === 'leave' || service === 'access') && (
              <div className="space-y-1.5">
                <label htmlFor="request-approver" className="block text-xs font-medium text-foreground">Approver</label>
                <Select
                  id="request-approver"
                  value={approverId}
                  onValueChange={setApproverId}
                  options={approverOptions}
                  aria-label="Approver"
                  className="w-full max-sm:min-h-11"
                />
                {directory.failed ? (
                  <p className="text-[11px] text-fg-3">
                    People could not be loaded; default routing stays available.{' '}
                    <button type="button" className="underline" onClick={directory.retry}>Retry</button>
                  </p>
                ) : (
                  <p className="text-[11px] text-fg-3">You can’t approve your own request.</p>
                )}
              </div>
            )}

            {service === 'purchase' && (
              <div className="space-y-1.5">
                <label htmlFor="request-amount" className="block text-xs font-medium text-foreground">Amount / scope (optional)</label>
                <input
                  id="request-amount"
                  type="text"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="e.g., $450 · 2 monitors"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
                />
              </div>
            )}

            {service === 'leave' && (
              <div className="space-y-1.5">
                <label htmlFor="request-dates" className="block text-xs font-medium text-foreground">Dates / duration (optional)</label>
                <input
                  id="request-dates"
                  type="text"
                  value={dates}
                  onChange={(e) => setDates(e.target.value)}
                  placeholder="e.g., Dec 14–16 · 3 days"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
                />
              </div>
            )}

            {service === 'access' && (
              <div className="space-y-1.5">
                <label htmlFor="request-system" className="block text-xs font-medium text-foreground">System / access (optional)</label>
                <input
                  id="request-system"
                  type="text"
                  value={system}
                  onChange={(e) => setSystem(e.target.value)}
                  placeholder="e.g., GitHub repository access"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
                />
              </div>
            )}

            {service !== 'feedback' && (
              <div className="space-y-1.5">
                <label htmlFor="request-priority" className="block text-xs font-medium text-foreground">Priority</label>
                <Select
                  id="request-priority"
                  value={priority}
                  onValueChange={(next) => setPriority(normalizePriority(next))}
                  options={[...PRIORITY_OPTIONS]}
                  aria-label="Priority"
                  className="w-full max-sm:min-h-11"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="request-details" className="block text-xs font-medium text-foreground">Details</label>
              <textarea
                id="request-details"
                rows={3}
                value={details}
                onChange={(e) => setDetails(e.target.value)}
                placeholder="Add context, scope, or supporting evidence for the reviewer"
                className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-2.5 rounded-lg bg-muted/35 p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                Destination and outcome
              </div>
              <dl className="space-y-1.5 text-xs leading-relaxed">
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-fg-3">Destination</dt>
                  <dd className="min-w-0 text-fg-2">{routingDestination()}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-fg-3">Approval</dt>
                  <dd className="min-w-0 text-fg-2">{routingApproverText()}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-fg-3">Outcome</dt>
                  <dd className="min-w-0 text-fg-2">{outcomeText(service, productName)}</dd>
                </div>
              </dl>
              <p className="text-[11px] text-fg-3">Uses live server data only.</p>
            </div>

            {error && <Alert>{error}</Alert>}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} className="max-sm:min-h-11">
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={action.pending} className="max-sm:min-h-11">
              {action.pending ? 'Submitting…' : 'Submit request'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export const CatalogView: React.FC<{
  actor: ActorInfo;
  directory: RequestDirectoryState;
  contexts: RequestContextsState;
  onCreated: (request: WorkRequest) => void;
}> = ({ actor, directory, contexts, onCreated }) => {
  const [openService, setOpenService] = useState<RequestService | null>(null);
  return (
    <section className="h-full overflow-y-auto px-4 py-5 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <div className="mb-3">
          <h2 className="text-[13px] font-semibold text-foreground">Request catalog</h2>
          <p className="mt-1 text-[13px] text-fg-3">
            Choose a service to review its destination, approvers and consequences before you submit.
          </p>
        </div>
        <ul className="divide-y divide-border border-y border-border">
          {CATALOG_SERVICES.map((service) => {
            const meta = SERVICE_META[service];
            return (
              <li key={service}>
                <button
                  type="button"
                  onClick={() => setOpenService(service)}
                  className="group flex min-h-14 w-full items-center gap-3 py-3.5 text-left transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset cursor-pointer"
                >
                  <ServiceIcon serviceId={meta.apiServiceId ?? ''} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-foreground">{meta.label}</span>
                    <span className="mt-0.5 block text-[13px] text-fg-3">{meta.description}</span>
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
          actor={actor}
          directory={directory}
          contexts={contexts}
          onClose={() => setOpenService(null)}
          onCreated={onCreated}
        />
      )}
    </section>
  );
};
