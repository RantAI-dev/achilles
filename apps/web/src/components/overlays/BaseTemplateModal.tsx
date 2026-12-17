import React, { useEffect, useState } from 'react';
import { Bug, Database, FolderKanban, Table2, Users } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useCreateFile } from '../../modules/workspace/useCreateFile';
import { useAchilles } from '../../store/AchillesContext';
import type { BaseTemplateId } from '../../types/achilles';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';

const TEMPLATES: {
  id: BaseTemplateId;
  title: string;
  description: string;
  Icon: React.FC<{ className?: string }>;
}[] = [
  {
    id: 'blank',
    title: 'Blank Table',
    description: 'Start fresh with a flexible table and custom views.',
    Icon: Table2,
  },
  {
    id: 'project',
    title: 'Project Tracker',
    description: 'Track milestones, owners, priorities, and delivery dates.',
    Icon: FolderKanban,
  },
  {
    id: 'crm',
    title: 'Sales CRM',
    description: 'Organize leads, deal stages, and next follow-ups.',
    Icon: Users,
  },
  {
    id: 'issues',
    title: 'Issue Tracker',
    description: 'Log bugs and requests with status triage and assignees.',
    Icon: Bug,
  },
];

export const BaseTemplateModal: React.FC = () => {
  const { baseTemplateModalOpen, setBaseTemplateModalOpen, activeModule } = useAchilles();
  const { canAccess } = useAccess();
  const { createFile, pending } = useCreateFile();
  const [selectedTemplate, setSelectedTemplate] = useState<BaseTemplateId>('project');
  const [name, setName] = useState('');
  const [submitError, setSubmitError] = useState<unknown>(null);

  useEffect(() => {
    if (baseTemplateModalOpen) {
      setSelectedTemplate('project');
      setName('');
      setSubmitError(null);
    }
  }, [baseTemplateModalOpen]);

  if (!canAccess('workspace.base')) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    // Opened over the Workspace screen, the Base goes where its New menu would put a file.
    const result = await createFile('base', {
      title: name,
      template: selectedTemplate,
      fromWorkspace: activeModule === 'workspace',
    });
    if (result.ok) {
      setBaseTemplateModalOpen(false);
    } else if (!('busy' in result) && result.error) {
      setSubmitError(result.error);
    }
  };

  return (
    <Dialog
      open={baseTemplateModalOpen}
      onOpenChange={(open) => {
        if (!pending) setBaseTemplateModalOpen(open);
      }}
    >
      <DialogContent className="max-w-lg p-0 overflow-hidden" showCloseButton={false}>
        <form onSubmit={handleSubmit}>
          <div className="px-5 py-4 border-b border-border flex items-start gap-3">
            <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
              <Database className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle>New Base</DialogTitle>
              <DialogDescription className="mt-0.5">
                Structured tables, Kanban boards, and dashboards for your team.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="new-base-name" className="text-xs font-medium text-foreground block">
                Name
              </label>
              <input
                id="new-base-name"
                type="text"
                autoFocus
                disabled={pending}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., Q4 Project Tracker"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-foreground">Choose a template</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {TEMPLATES.map((tpl) => {
                  const selected = selectedTemplate === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      disabled={pending}
                      onClick={() => setSelectedTemplate(tpl.id)}
                      className={`text-left rounded-lg border p-3.5 transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                        selected
                          ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30'
                          : 'border-border bg-card hover:bg-accent/50'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <tpl.Icon
                          className={`h-4 w-4 shrink-0 ${
                            selected ? 'text-primary' : 'text-muted-foreground'
                          }`}
                        />
                        <span className="text-sm font-semibold text-foreground">{tpl.title}</span>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        {tpl.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {submitError ? (
              <p role="alert" className="text-sm text-destructive">
                {formatMutationError(submitError)}
              </p>
            ) : null}
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => setBaseTemplateModalOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={pending}>
              {pending ? 'Creating…' : 'Create Base'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
