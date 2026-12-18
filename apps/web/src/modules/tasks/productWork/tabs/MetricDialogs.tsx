import React, { useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { Metric, MetricDirection, ProductKey } from '../model/types';
import { followUpKey, followUpTitle, formatMetricValue } from '../model/insights';
import { useProductWorkStore } from '../store';
import {
  DialogFooter,
  ErrorText,
  SelectField,
  TextField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const AddMetricDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  workspace: TabBase['workspace'];
  projects: TabBase['projects'];
  users: TabBase['users'];
  currentUser: TabBase['currentUser'];
  productKey: ProductKey;
  viewerId: string;
  today: string;
}> = ({ open, onClose, workspace, projects, users, currentUser, productKey, viewerId, today }) => {
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('%');
  const [direction, setDirection] = useState('');
  const [baseline, setBaseline] = useState('0');
  const [target, setTarget] = useState('100');
  const [resourceType, setResourceType] = useState<'feature' | 'project'>(
    workspace.features.length ? 'feature' : 'project'
  );
  const [featureId, setFeatureId] = useState(workspace.features[0]?.id ?? '');
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  const [releaseId, setReleaseId] = useState('');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [reviewDate, setReviewDate] = useState(today);
  const [sourceKind, setSourceKind] = useState<'manual' | 'base'>('manual');
  const [error, setError] = useState<string | null>(null);
  const releasedForFeature = workspace.releases.filter(
    (release) =>
      release.status === 'Released' &&
      (release.snapshot?.features ?? []).some((entry) => entry.id === featureId)
  );
  const activeUsers = users.filter((user) => user.orgRole !== 'guest');
  const releasedOptions = releasedForFeature.map((release) => ({
    value: release.id,
    label: release.snapshot?.name ?? release.name,
  }));
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Add metric" className="max-w-2xl">
        <div className="max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
          <TextField label="Metric name" value={name} onChange={setName} placeholder="e.g. Weekly active teams" />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <TextField label="Unit" value={unit} onChange={setUnit} placeholder="%, days, seats" />
            <SelectField
              label="Direction"
              value={direction}
              onChange={setDirection}
              options={[
                { value: '', label: 'Choose direction' },
                { value: 'increase', label: 'Higher is better' },
                { value: 'decrease', label: 'Lower is better' },
              ]}
            />
            <TextField label="Baseline" type="number" value={baseline} onChange={setBaseline} />
            <TextField label="Target" type="number" value={target} onChange={setTarget} />
            <SelectField
              label="Owner resource"
              value={resourceType}
              onChange={(value) => setResourceType(value as 'feature' | 'project')}
              options={[
                { value: 'feature', label: 'Feature' },
                { value: 'project', label: 'Project' },
              ]}
            />
            {resourceType === 'feature' ? (
              <SelectField
                label="Feature"
                value={featureId}
                onChange={(value) => {
                  setFeatureId(value);
                  setReleaseId('');
                }}
                options={workspace.features.map((feature) => ({ value: feature.id, label: feature.name }))}
              />
            ) : (
              <SelectField
                label="Project"
                value={projectId}
                onChange={setProjectId}
                options={projects.map((project) => ({
                  value: project.id,
                  label: `${project.key} · ${project.name}`,
                }))}
              />
            )}
            {resourceType === 'feature' && releasedOptions.length > 0 && (
              <SelectField
                label="Related release (optional)"
                value={releaseId}
                onChange={setReleaseId}
                options={[{ value: '', label: 'No release' }, ...releasedOptions]}
              />
            )}
            <SelectField
              label="Measurement owner"
              value={ownerId}
              onChange={setOwnerId}
              options={activeUsers.map((user) => ({ value: user.id, label: user.name }))}
            />
            <TextField label="Review date" type="date" value={reviewDate} onChange={setReviewDate} />
            <SelectField
              label="Source"
              value={sourceKind}
              onChange={(value) => setSourceKind(value as 'manual' | 'base')}
              options={[
                { value: 'manual', label: 'Manual observation' },
                { value: 'base', label: 'Base reference' },
              ]}
            />
          </div>
          <p className="text-[11px] text-muted-foreground">
            A metric belongs to exactly one feature or project. Percentages stay between 0 and 100. When baseline equals target, direction is required and relative progress stays blank.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!name.trim()}
            onClick={() => {
              const result = useProductWorkStore.getState().saveMetric(viewerId, productKey, {
                name,
                unit,
                direction: direction ? (direction as MetricDirection) : undefined,
                baseline: Number(baseline),
                target: Number(target),
                featureId: resourceType === 'feature' ? featureId : undefined,
                projectId: resourceType === 'project' ? projectId : undefined,
                releaseId: resourceType === 'feature' && releaseId ? releaseId : undefined,
                ownerId,
                reviewDate,
                sourceKind,
              });
              if (result.error) {
                setError(result.error);
                return;
              }
              onClose();
            }}
          >
            Save metric
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const ObservationDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  metric?: Metric;
  supersedesId?: string;
  today: string;
  currentUser: TabBase['currentUser'];
  onSave: (input: {
    value: number;
    period: string;
    source: string;
    learning: string;
    supersedesId?: string;
  }) => string | null;
}> = ({ open, onClose, metric, supersedesId, today, onSave }) => {
  const [value, setValue] = useState('');
  const [period, setPeriod] = useState(today);
  const [source, setSource] = useState('');
  const [learning, setLearning] = useState('');
  const [supersedes, setSupersedes] = useState(supersedesId ?? '');
  const [error, setError] = useState<string | null>(null);
  if (!metric) return null;
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={`Log observation · ${metric.name}`} className="max-w-lg">
        <div className="max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
          <TextField
            label={`Observed value (${metric.unit})`}
            type="number"
            value={value}
            onChange={setValue}
            step="any"
          />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <TextField label="Period" type="date" value={period} onChange={setPeriod} />
            <TextField label="Source" value={source} onChange={setSource} placeholder="e.g. Base report" />
          </div>
          <TextField label="Learning" value={learning} onChange={setLearning} textarea />
          <SelectField
            label="Corrects observation (optional)"
            value={supersedes}
            onChange={setSupersedes}
            options={[
              { value: '', label: 'New observation' },
              ...metric.observations.map((entry) => ({
                value: entry.id,
                label: `${formatMetricValue(metric, entry.value)} · ${formatDate(entry.period)}`,
              })),
            ]}
          />
          <p className="text-[11px] text-muted-foreground">
            Observations are append-only. Latest value uses period, then recording time. Zero is different from no measurement.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              if (value.trim() === '') {
                setError('Enter a numeric observed value.');
                return;
              }
              const message = onSave({
                value: Number(value),
                period,
                source,
                learning,
                supersedesId: supersedes || undefined,
              });
              if (message) setError(message);
            }}
          >
            Save observation
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const FollowUpDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  metric?: Metric;
  observationId: string;
  workspace: TabBase['workspace'];
  destinations: ProductKey[];
  workspaceNames: Map<string, string>;
  onOpenRef: (ref: { kind: 'opportunity' | 'task'; id: string }) => void;
  onSave: (destinationKey: ProductKey | null) => string | null;
}> = ({ open, onClose, metric, observationId, workspace, destinations, workspaceNames, onOpenRef, onSave }) => {
  const [destination, setDestination] = useState<string>(
    destinations.length === 1 ? destinations[0] : ''
  );
  const [error, setError] = useState<string | null>(null);
  if (!metric) return null;
  const observation = metric.observations.find((entry) => entry.id === observationId);
  if (!observation) return null;
  const selectedDestination = destination && destination !== '__standalone__' ? (destination as ProductKey) : null;
  const existing = workspace.followUps[followUpKey(observationId, selectedDestination)];
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Create follow-up" className="max-w-lg">
        <div className="space-y-3 px-5 py-4">
          {destinations.length > 1 && (
            <SelectField
              label="Discovery destination"
              value={destination}
              onChange={setDestination}
              options={[
                { value: '', label: 'Choose destination product' },
                ...destinations.map((key) => ({
                  value: key,
                  label: workspaceNames.get(key) ?? key,
                })),
                { value: '__standalone__', label: 'Standalone task' },
              ]}
              hint="The review and destination IDs prevent duplicate follow-ups on retry."
            />
          )}
          {destinations.length === 1 && (
            <p className="text-[13px] text-foreground">
              Destination product · {workspaceNames.get(destinations[0]) ?? destinations[0]}
            </p>
          )}
          {destinations.length === 0 && (
            <p className="text-[13px] text-foreground">
              This project has no linked product, so the follow-up becomes a standalone Task.
            </p>
          )}
          <div className="rounded-md border border-border p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{followUpTitle(metric.name)}</p>
            <p className="mt-1 whitespace-pre-wrap">{observation.learning || metric.name}</p>
            <p className="mt-1">Source · {observation.source} · {formatDate(observation.period)}</p>
          </div>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={destinations.length > 1 && !destination}
            onClick={() => {
              if (existing) {
                onOpenRef(existing);
                onClose();
                return;
              }
              const resolvedDestination =
                destinations.length === 1
                  ? selectedDestination
                  : destination === '__standalone__'
                    ? null
                    : selectedDestination;
              const message = onSave(resolvedDestination);
              if (message) setError(message);
            }}
          >
            {existing ? 'Open existing follow-up' : 'Create follow-up'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
