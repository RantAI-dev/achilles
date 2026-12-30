import React, { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import type { WorkItemApprovalLink } from '../../../../api/clients/work/delivery';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import { Section } from '../../taskDetailParts';
import { useAchilles } from '../../../../store/AchillesContext';
import { useWorkApi, useIdempotencyKey, isGuestUser, isWorkConflict } from './api';
import { useWorkApprovals } from './queries';
import { personName, type PersonOption } from './people';
import { formatDateTime } from './labels';
import { useUnknownName } from '../unknownName';

const STATUS_LABEL: Record<WorkItemApprovalLink['status'], string> = {
  pending: 'Pending decision',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  declined: 'Declined',
};

const STATUS_TONE: Record<WorkItemApprovalLink['status'], string> = {
  pending: 'cal-tone-orange',
  approved: 'cal-tone-green',
  changes_requested: 'cal-tone-orange',
  declined: 'cal-tone-red',
};

export interface WorkApprovalsProps {
  detail: WorkItemDetail;
  people: readonly PersonOption[];
}

export const WorkApprovals: React.FC<WorkApprovalsProps> = ({ detail, people }) => {
  const unknownName = useUnknownName();
  const api = useWorkApi();
  const app = useAchilles();
  const keys = useIdempotencyKey();
  const approvals = useWorkApprovals(detail.id);
  const [formOpen, setFormOpen] = useState(false);
  const [approverId, setApproverId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const approverChoices = useMemo(
    () =>
      people.filter(
        (person) =>
          person.id !== app.currentUser.id && person.orgRole !== 'guest',
      ),
    [people, app.currentUser.id],
  );

  const mutation = useMutation({
    mutationFn: (input: { expectedVersion: number; approverId: string; key: string }) =>
      api.delivery.createWorkApprovalRequest(
        detail.id,
        {
          expectedVersion: input.expectedVersion,
          approverId: input.approverId,
          stepName: 'Approval',
        },
        { idempotencyKey: input.key },
      ),
  });

  const rows = approvals.data ?? [];
  const canRequest =
    detail.capabilities.canEdit &&
    !detail.isArchived &&
    detail.typeKey !== 'epic' &&
    !isGuestUser(app.currentUser.orgRole);

  const submit = async () => {
    if (mutation.isPending) return;
    if (!approverId || approverId === app.currentUser.id) {
      setError('Choose an active approver other than yourself.');
      return;
    }
    setError('');
    setNotice('');
    const body = { expectedVersion: detail.version, approverId, stepName: 'Approval' };
    try {
      const created = await mutation.mutateAsync({
        ...body,
        key: keys.keyFor(body),
      });
      keys.reset();
      await api.invalidate();
      setFormOpen(false);
      setApproverId('');
      setNotice(`Approval requested · ${created.requestNumber}.`);
    } catch (caught) {
      const text = formatMutationError(caught);
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(`${text} Latest values were loaded; review before retrying.`);
      } else {
        setError(text);
      }
    }
  };

  return (
    <Section
      title="Approval gates"
      aside={
        rows.length
          ? `${rows.filter((row) => row.status !== 'approved').length} open`
          : undefined
      }
    >
      {approvals.isError && rows.length === 0 ? (
        <div className="space-y-2">
          <p
            role="alert"
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
          >
            {formatMutationError(approvals.error)}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void approvals.refetch()}
            className="max-md:h-11"
          >
            Retry approval gates
          </Button>
        </div>
      ) : approvals.isPending ? (
        <p role="status" className="text-xs text-fg-3">
          Loading approval gates…
        </p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-fg-3">No approval gates requested.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li
              key={row.id}
              className="rounded-md border border-border bg-card px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{row.stepName}</span>
                <span
                  className={`${STATUS_TONE[row.status]} rounded-md bg-[var(--ce-bg)] px-2 py-0.5 font-medium text-[var(--ce-text)]`}
                >
                  {STATUS_LABEL[row.status]}
                </span>
              </div>
              <dl className="mt-1.5 grid grid-cols-[88px_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-fg-3">
                <dt>Request</dt>
                <dd className="font-mono text-[11px] text-fg-2">
                  {row.requestNumber} · rev {row.revision}
                </dd>
                <dt>Approver</dt>
                <dd>{personName(people, row.approverId, unknownName)}</dd>
                {row.decidedBy && (
                  <>
                    <dt>Decided by</dt>
                    <dd>
                      {personName(people, row.decidedBy, unknownName)}
                      {row.decidedAt ? ` · ${formatDateTime(row.decidedAt)}` : ''}
                    </dd>
                  </>
                )}
                {row.reason && (
                  <>
                    <dt>Note</dt>
                    <dd className="break-words text-fg-2">{row.reason}</dd>
                  </>
                )}
              </dl>
            </li>
          ))}
        </ul>
      )}

      {approvals.isError && rows.length > 0 && (
        <p
          role="alert"
          className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          Could not refresh approval gates. {formatMutationError(approvals.error)}
        </p>
      )}

      {canRequest && !formOpen && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setError('');
              setNotice('');
              setFormOpen(true);
            }}
            className="max-md:h-11"
          >
            Request approval
          </Button>
          <span className="text-xs text-fg-3">
            Approvers decide on the Requests page.
          </span>
        </div>
      )}

      {canRequest && formOpen && (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="mt-2 space-y-2 rounded-md border border-border bg-muted/20 p-3"
        >
          <label className={labelClass}>
            <span>Approver</span>
            <select
              aria-label="Approver"
              value={approverId}
              disabled={mutation.isPending}
              onChange={(event) => {
                setApproverId(event.target.value);
                setError('');
              }}
              className={`${inputClass} h-8 max-md:h-11`}
            >
              <option value="">Choose an approver</option>
              {approverChoices.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </label>
          {error && (
            <p
              role="alert"
              className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={mutation.isPending} className="max-md:h-11">
              {mutation.isPending ? 'Requesting…' : 'Send approval request'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => {
                setFormOpen(false);
                setError('');
              }}
              className="max-md:h-11"
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {error && !formOpen && (
        <p
          role="alert"
          className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-1.5 text-xs text-fg-2">
          {notice}
        </p>
      )}
    </Section>
  );
};
