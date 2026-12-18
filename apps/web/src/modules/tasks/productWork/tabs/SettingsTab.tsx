import React, { useState } from 'react';
import { FolderKanban, Layers, Pencil, Plus, Users } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { useProductWorkStore } from '../store';
import {
  Card,
  DialogFooter,
  ErrorText,
  KeyValue,
  PersonLabel,
  SelectField,
  TextField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const SettingsTab: React.FC<TabBase & { onNavigateTab: (tab: string) => void }> = ({
  productKey,
  productName,
  workspace,
  canManage,
  archived,
  users,
  getUser,
  viewerId,
  currentUser,
  clock,
  open,
  teams,
  onNavigateTab,
}) => {
  const [areaDialog, setAreaDialog] = useState<{ id?: string; name: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const meta = workspace.meta;
  const areaRows = workspace.areas.map((area) => ({
    area,
    count: workspace.features.filter((feature) => feature.areaId === area.id).length,
  }));
  const linkedTeams = teams.links.filter((link) => link.context === productKey);
  const linkedProjects = teams.productProjects(productKey) ?? [];

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Card
        title="Product settings"
        aside={
          canManage && !archived ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setEditing(true)}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              Edit product
            </Button>
          ) : undefined
        }
      >
        <dl>
          <KeyValue label="Name">{productName}</KeyValue>
          <KeyValue label="Owner">
            <PersonLabel user={getUser(meta.ownerId)} />
          </KeyValue>
          <KeyValue label="Audience">{meta.audience || '—'}</KeyValue>
          <KeyValue label="Vision">{meta.vision || '—'}</KeyValue>
          <KeyValue label="Review date">{formatDate(meta.reviewDate)}</KeyValue>
          <KeyValue label="State">{archived ? 'Archived' : 'Active'}</KeyValue>
        </dl>
        <p className="mt-3 text-[11px] text-muted-foreground">
          Product identity and archive follow the shared workspace context. Editing keeps links and history intact.
        </p>
      </Card>

      <Card
        title="Areas"
        aside={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!canManage || archived}
            title={!canManage ? 'View only — ask a product manager to add areas.' : undefined}
            onClick={() => setAreaDialog({ name: '' })}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New area
          </Button>
        }
      >
        {areaRows.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No areas yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {areaRows.map(({ area, count }) => (
              <li key={area.id} className="flex min-w-0 items-center justify-between gap-2 px-3 py-2">
                <span className="flex min-w-0 items-center gap-2 text-[13px] text-foreground">
                  <Layers className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{area.name}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {count} feature(s)
                  </span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={!canManage || archived}
                  title={!canManage ? 'View only — ask a product manager to rename areas.' : undefined}
                  onClick={() => setAreaDialog({ id: area.id, name: area.name })}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  Rename
                </Button>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-[11px] text-muted-foreground">
          General starts as the default area for a new product. Moving an area keeps its subfeatures and validates sibling names.
        </p>
      </Card>

      <Card title="Projects">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-[13px] text-foreground">
            <FolderKanban className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {linkedProjects.length} linked project(s)
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => onNavigateTab('projects')}>
            Manage projects
          </Button>
        </div>
      </Card>

      <Card title="Teams">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-[13px] text-foreground">
            <Users className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {linkedTeams.length} linked team(s)
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => open({ kind: 'teams', context: productKey })}
          >
            Open Teams
          </Button>
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground">
          Team participation is managed in the shared Teams workspace. Linking a team does not change project access.
        </p>
      </Card>

      {areaDialog && (
        <AreaDialog
          open
          onClose={() => setAreaDialog(null)}
          initialName={areaDialog.name}
          editing={!!areaDialog.id}
          onSave={(name) => {
            const error = useProductWorkStore
              .getState()
              .saveArea(
                viewerId,
                productKey,
                { id: areaDialog.id, name },
                currentUser.id,
                clock
              );
            if (error) return error;
            setAreaDialog(null);
            return null;
          }}
        />
      )}

      {editing && (
        <ProductDialog
          open={editing}
          onClose={() => setEditing(false)}
          initial={meta}
          users={users}
          onSave={(patch) =>
            useProductWorkStore.getState().saveProductMeta(viewerId, productKey, patch)
          }
        />
      )}
    </div>
  );
};

const AreaDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  initialName: string;
  editing: boolean;
  onSave: (name: string) => string | null;
}> = ({ open, onClose, initialName, editing, onSave }) => {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={editing ? 'Rename area' : 'New area'} className="max-w-md">
        <div className="space-y-3 px-5 py-4">
          <TextField label="Area name" value={name} onChange={setName} />
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              const message = onSave(name);
              if (message) setError(message);
            }}
          >
            Save area
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const ProductDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  initial: TabBase['workspace']['meta'];
  users: TabBase['users'];
  onSave: (patch: Partial<TabBase['workspace']['meta']>) => void;
}> = ({ open, onClose, initial, users, onSave }) => {
  const [form, setForm] = useState(initial);
  const set = (key: keyof typeof form, value: string | number) =>
    setForm((current) => ({ ...current, [key]: value }));
  const activeUsers = users.filter((user) => user.orgRole !== 'guest');
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Edit product" className="max-w-xl">
        <div className="max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
          <SelectField
            label="Owner"
            value={form.ownerId}
            onChange={(value) => set('ownerId', value)}
            options={activeUsers.map((user) => ({ value: user.id, label: user.name }))}
          />
          <TextField label="Audience" value={form.audience} onChange={(value) => set('audience', value)} />
          <TextField label="Vision" value={form.vision} onChange={(value) => set('vision', value)} textarea />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <TextField label="Objective" value={form.goal} onChange={(value) => set('goal', value)} />
            <TextField label="Initiative" value={form.initiative} onChange={(value) => set('initiative', value)} />
            <TextField label="Key result" value={form.metricName} onChange={(value) => set('metricName', value)} />
            <TextField label="Unit" value={form.unit} onChange={(value) => set('unit', value)} />
            <TextField
              label="Baseline"
              type="number"
              value={String(form.base)}
              onChange={(value) => set('base', Number(value))}
            />
            <TextField
              label="Target"
              type="number"
              value={String(form.target)}
              onChange={(value) => set('target', Number(value))}
            />
            <TextField
              label="Review date"
              type="date"
              value={form.reviewDate}
              onChange={(value) => set('reviewDate', value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              onSave({ ...form, base: Number(form.base), target: Number(form.target) });
              onClose();
            }}
          >
            Save product
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
