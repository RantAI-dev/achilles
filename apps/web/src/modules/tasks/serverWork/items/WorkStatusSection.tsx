import React, { useState } from 'react';
import { useVersionAtOpen } from '../heldVersion';
import { useMutation } from '@tanstack/react-query';
import { Circle, CircleCheck, CircleDot } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { cn } from '../../../../lib/cn';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import { Section } from '../../taskDetailParts';
import { useWorkApi, useIdempotencyKey, isWorkConflict } from './api';
import { canMoveStage, STAGE_CATEGORIES, flowLabels, isTerminal, stageIndex, statusLabel } from './labels';

export interface WorkStatusSectionProps {
  detail: WorkItemDetail;
}

export const WorkStatusSection: React.FC<WorkStatusSectionProps> = ({ detail }) => {
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reopenTarget, setReopenTarget] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [dialogError, setDialogError] = useState('');

  const [reopenVersion, retakeVersion] = useVersionAtOpen(reopenTarget !== null, detail.version);

  const transitionMutation = useMutation({
    mutationFn: (input: {
      expectedVersion: number;
      category: string;
      reason: string | null;
      key: string;
    }) =>
      api.items.transitionWorkItem(
        detail.id,
        {
          expectedVersion: input.expectedVersion,
          category: input.category,
          reason: input.reason,
        },
        { idempotencyKey: input.key },
      ),
  });

  const lockedReason =
    detail.typeKey === 'epic'
      ? 'Epic status follows its children.'
      : detail.typeKey === 'approval'
        ? 'Approval status changes through its decision.'
        : detail.isArchived
          ? 'Archived work is read-only.'
          : detail.isBlocked
            ? 'Resolve blockers before changing status.'
            : !detail.capabilities.canTransition
              ? 'You cannot change the status of this work.'
              : null;

  const runTransition = async (category: string, reason: string | null) => {
    setError('');
    setNotice('');
    setDialogError('');
    const body = { expectedVersion: reopenVersion, category, reason };
    try {
      const updated = await transitionMutation.mutateAsync({
        ...body,
        key: keys.keyFor(body),
      });
      keys.reset();
      api.putDetail(updated);
      await api.invalidate();
      setReopenTarget(null);
      setReopenReason('');
      setNotice(`Status changed to ${statusLabel(updated.typeKey, updated.category)}.`);
      return true;
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        await retakeVersion();
        const text = `${formatMutationError(caught)} Latest values were loaded; review before retrying.`;
        if (reopenTarget) setDialogError(text);
        else setError(text);
      } else {
        const text = formatMutationError(caught);
        if (reopenTarget) setDialogError(text);
        else setError(text);
      }
      return false;
    }
  };

  const requestTransition = (category: string) => {
    if (transitionMutation.isPending || category === detail.category ||
        !canMoveStage(detail.typeKey, detail.category, category)) return;
    if (lockedReason) {
      setError(lockedReason);
      return;
    }
    if (isTerminal(detail.category) && !isTerminal(category)) {
      setReopenTarget(category);
      setReopenReason('');
      setDialogError('');
      setError('');
      return;
    }
    void runTransition(category, null);
  };

  const labels = flowLabels(detail.typeKey);
  const currentStage = stageIndex(detail.category);
  const statusChoices = [
    ...(STAGE_CATEGORIES.includes(detail.category as (typeof STAGE_CATEGORIES)[number])
      ? []
      : [detail.category]),
    ...STAGE_CATEGORIES,
  ];
  const selectDisabled = !!lockedReason || transitionMutation.isPending;

  return (
    <>
      <Section title="Workflow">
        <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <dt className="flex h-8 items-center text-[13px] text-fg-3 max-md:h-10">Status</dt>
          <dd className="flex min-h-8 min-w-0 items-center max-md:min-h-10">
            <select
              aria-label="Status"
              value={detail.category}
              disabled={selectDisabled}
              onChange={(event) => requestTransition(event.target.value)}
              className={`${inputClass} h-8 max-md:h-11`}
            >
              {statusChoices.map((category) => (
                <option key={category} value={category} disabled={!canMoveStage(detail.typeKey, detail.category, category)}>
                  {statusLabel(detail.typeKey, category)}
                </option>
              ))}
            </select>
          </dd>
        </dl>
        {lockedReason && (
          <p className="mt-1.5 text-xs text-fg-3">{lockedReason}</p>
        )}
        {error && (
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
        <ol className="mt-2 space-y-0.5">
          {labels.map((label, index) => {
            const current = currentStage === index;
            const past = currentStage > index;
            const Icon = past ? CircleCheck : current ? CircleDot : Circle;
            const category = STAGE_CATEGORIES[index]!;
            return (
              <li key={`${label}-${index}`}>
                <button
                  type="button"
                  aria-label={`Set status to ${label}`}
                  aria-current={current ? 'step' : undefined}
                  disabled={!!lockedReason || transitionMutation.isPending || current || !canMoveStage(detail.typeKey, detail.category, category)}
                  onClick={() => requestTransition(category)}
                  className={cn(
                    'inline-flex min-h-8 items-center gap-2 rounded-md px-1 text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer disabled:cursor-default',
                    current ? 'font-semibold text-foreground' : past ? 'text-fg-2' : 'text-fg-3',
                    !current && !lockedReason && 'hover:bg-hover hover:text-foreground',
                  )}
                >
                  <Icon
                    className={cn(
                      'h-3.5 w-3.5',
                      past ? 'text-ok' : current ? 'text-primary' : 'text-fg-3',
                    )}
                  />
                  {label}
                </button>
              </li>
            );
          })}
        </ol>
      </Section>

      <Dialog
        open={reopenTarget !== null}
        onOpenChange={(open) => {
          if (!open && !transitionMutation.isPending) {
            setReopenTarget(null);
            setDialogError('');
          }
        }}
      >
        <DialogContent
          title="Reopen work"
          description="Reopening completed work requires a reason."
          className="max-w-md p-0 overflow-hidden"
        >
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!reopenTarget || transitionMutation.isPending) return;
              const reason = reopenReason.trim();
              if (!reason) {
                setDialogError('Enter a reason for reopening.');
                return;
              }
              void runTransition(reopenTarget, reason);
            }}
            className="flex flex-col"
          >
            <div className="space-y-3 p-5">
              <label className={labelClass}>
                <span>Reason</span>
                <textarea
                  aria-label="Reason"
                  value={reopenReason}
                  onChange={(event) => {
                    setReopenReason(event.target.value);
                    setDialogError('');
                  }}
                  rows={3}
                  className={inputClass}
                />
              </label>
              {dialogError && (
                <p
                  role="alert"
                  className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
                >
                  {dialogError}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
              <Button
                type="button"
                variant="outline"
                onClick={() => setReopenTarget(null)}
                disabled={transitionMutation.isPending}
                className="max-md:h-11"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={transitionMutation.isPending || !reopenReason.trim()}
                className="max-md:h-11"
              >
                {transitionMutation.isPending ? 'Reopening…' : 'Reopen work'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
};
