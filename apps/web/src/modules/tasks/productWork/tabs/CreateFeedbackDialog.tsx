import React, { useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { OpportunityStage, Priority } from '../model/types';
import { useProductWorkStore } from '../store';
import {
  DialogFooter,
  ErrorText,
  SelectField,
  StageBadge,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const CreateFeedbackDialog: React.FC<
  TabBase & {
    dialogOpen: boolean;
    onClose: () => void;
    onCreated?: (id: string) => void;
    initialFeatureIds?: string[];
  }
> = ({
  dialogOpen,
  onClose,
  onCreated,
  initialFeatureIds = [],
  productKey,
  workspace,
  viewerId,
  currentUser,
  users,
  clock,
}) => {
  const [title, setTitle] = useState('');
  const [problem, setProblem] = useState('');
  const [source, setSource] = useState('');
  const [ownerId, setOwnerId] = useState(
    workspace.meta.ownerId || currentUser.id
  );
  const [priority, setPriority] = useState<Priority>('Medium');
  const [stage, setStage] = useState<OpportunityStage>('Next');
  const [targetDate, setTargetDate] = useState('');
  const [featureIds, setFeatureIds] = useState<string[]>(initialFeatureIds);
  const [quote, setQuote] = useState('');
  const [sender, setSender] = useState('');
  const [sourceKind, setSourceKind] = useState('interview');
  const [sourceId, setSourceId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ownerOptions = users
    .filter((user) => user.orgRole !== 'guest')
    .map((user) => ({ value: user.id, label: user.name }));
  const availableFeatures = workspace.features.filter(
    (feature) => feature.stage !== 'Retired' || featureIds.includes(feature.id)
  );

  const save = () => {
    setError(null);
    const evidence =
      quote.trim() && sender.trim()
        ? {
            sourceKind: sourceKind.trim() || 'manual',
            sourceId: sourceId.trim(),
            quote: quote.trim(),
            sender: sender.trim(),
            recordedAt: clock,
          }
        : undefined;
    const result = useProductWorkStore.getState().createOpportunity(
      viewerId,
      productKey,
      {
        title,
        problem,
        source,
        ownerId,
        priority,
        stage,
        targetDate: targetDate || undefined,
      },
      evidence,
      currentUser.id,
      clock
    );
    if (result.error || !result.id) {
      setError(result.error ?? 'Could not save feedback.');
      return;
    }
    if (featureIds.length) {
      const linkError = useProductWorkStore
        .getState()
        .editOpportunity(
          viewerId,
          productKey,
          result.id,
          { featureIds },
          currentUser.id,
          clock
        );
      if (linkError) {
        setError(linkError);
        return;
      }
    }
    onClose();
    onCreated?.(result.id);
  };

  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Add feedback" className="max-w-2xl">
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          <TextField
            label="Customer problem"
            value={title}
            onChange={setTitle}
            placeholder="What needs to change?"
            required
          />
          <TextField
            label="Evidence context"
            value={problem}
            onChange={setProblem}
            textarea
            placeholder="Capture the problem in the customer's words."
            required
          />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <TextField
              label="Source"
              value={source}
              onChange={setSource}
              placeholder="Interview, ticket or meeting"
              required
            />
            <SelectField
              label="Owner"
              value={ownerId}
              onChange={setOwnerId}
              options={ownerOptions}
            />
            <SelectField
              label="Priority"
              value={priority}
              onChange={(value) => setPriority(value as Priority)}
              options={[
                { value: 'Low', label: 'Low' },
                { value: 'Medium', label: 'Medium' },
                { value: 'High', label: 'High' },
                { value: 'Urgent', label: 'Urgent' },
              ]}
            />
            <SelectField
              label="Roadmap"
              value={stage}
              onChange={(value) => setStage(value as OpportunityStage)}
              options={[
                { value: 'Now', label: 'Now' },
                { value: 'Next', label: 'Next' },
                { value: 'Later', label: 'Later' },
                { value: 'Deferred', label: 'Deferred' },
                { value: 'Archived', label: 'Archived' },
              ]}
            />
            <TextField
              label="Target date (optional)"
              type="date"
              value={targetDate}
              onChange={setTargetDate}
            />
          </div>

          <div className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">Features (optional)</h3>
            {availableFeatures.length === 0 ? (
              <p className="text-xs text-muted-foreground">No features in this product yet.</p>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                {availableFeatures.map((feature) => (
                  <label
                    key={feature.id}
                    htmlFor={`feedback-feature-${feature.id}`}
                    className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-[13px] hover:bg-hover/60"
                  >
                    <Checkbox
                      id={`feedback-feature-${feature.id}`}
                      checked={featureIds.includes(feature.id)}
                      onCheckedChange={() =>
                        setFeatureIds((current) =>
                          current.includes(feature.id)
                            ? current.filter((id) => id !== feature.id)
                            : [...current, feature.id]
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate">{feature.name}</span>
                    <StageBadge stage={feature.stage} />
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
            <h3 className="text-[13px] font-semibold text-foreground">First signal (optional)</h3>
            <p className="text-[11px] text-muted-foreground">
              Signals are counted separately from work items. Duplicate source kind and source ID pairs are ignored.
            </p>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <TextField label="Quote or summary" value={quote} onChange={setQuote} />
              <TextField label="Sender" value={sender} onChange={setSender} />
              <SelectField
                label="Source kind"
                value={sourceKind}
                onChange={setSourceKind}
                options={[
                  { value: 'interview', label: 'Interview' },
                  { value: 'ticket', label: 'Support ticket' },
                  { value: 'meeting', label: 'Meeting' },
                  { value: 'base', label: 'Base record' },
                  { value: 'manual', label: 'Manual note' },
                ]}
              />
              <TextField
                label="Source ID (optional)"
                value={sourceId}
                onChange={setSourceId}
                hint="Manual signals get their own ID."
              />
            </div>
          </div>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={save}>
            Save feedback
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
