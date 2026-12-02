import React, { useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  BarChart3,
  Database,
  GitBranch,
  Globe,
  Lock,
  Plus,
  Send,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import { canEditAsset, canViewAsset } from '../../../lib/permissions';
import type { WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../../components/ui/select';

const DEPT_OPTIONS: SelectOption[] = [
  { value: 'Engineering', label: 'Engineering' },
  { value: 'Product', label: 'Product' },
  { value: 'Design', label: 'Design' },
  { value: 'Operations', label: 'Operations' },
];

export const FormView: React.FC<{ asset: WorkspaceAsset; canEdit?: boolean }> = ({
  asset,
  canEdit: canEditProp,
}) => {
  const {
    currentUser,
    assets,
    spaces,
    teams,
    baseRecords,
    addBaseRecord,
    openWorkspaceAsset,
    showToast,
  } = useAchilles();
  const [tab, setTab] = useState<'builder' | 'summary'>('builder');
  const [sampleTitle, setSampleTitle] = useState('');
  const [sampleDept, setSampleDept] = useState('Engineering');

  const canEdit = canEditProp ?? canEditAsset(currentUser, asset, spaces, teams);
  // Explicit link first, otherwise the first Base the viewer can see. Undefined when none exists.
  const backingBaseId =
    asset.backingBaseId ??
    assets.find((a) => a.type === 'base' && canViewAsset(currentUser, a, spaces, teams))?.id;
  const backingBase = backingBaseId ? assets.find((a) => a.id === backingBaseId) : undefined;
  const canViewBackingBase = Boolean(
    backingBase && canViewAsset(currentUser, backingBase, spaces, teams)
  );
  const canEditBackingBase = Boolean(
    backingBase && canEditAsset(currentUser, backingBase, spaces, teams)
  );
  const canSubmitToBackingBase = canEdit && canViewBackingBase && canEditBackingBase;
  const feedbackRows =
    backingBaseId && canViewBackingBase
      ? baseRecords.filter((r) => r.tableId === backingBaseId)
      : [];

  const openBackingBase = () => {
    if (backingBaseId) openWorkspaceAsset(backingBaseId);
  };

  const handleTestSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitToBackingBase || !backingBaseId) {
      showToast(
        'Submission restricted',
        'You need edit access to the linked Base table to write live form responses.',
        'info'
      );
      return;
    }
    if (!sampleTitle.trim()) return;
    addBaseRecord(backingBaseId, sampleTitle.trim(), sampleDept);
    setSampleTitle('');
    setTab('summary');
    showToast('Form response recorded', 'Added directly to the linked Base table.', 'success');
  };

  return (
    <div className="flex-1 flex flex-col bg-muted/25 overflow-hidden">
      {/* Top Form Controls */}
      <div className="px-6 py-2.5 border-b border-border bg-card flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<'builder' | 'summary'>
          size="sm"
          value={tab}
          onValueChange={setTab}
          ariaLabel="Form view"
          options={[
            { value: 'builder', label: 'Form Builder & Branching' },
            {
              value: 'summary',
              label: 'Summary',
              icon: <BarChart3 className="h-3.5 w-3.5" />,
              count: canViewBackingBase ? feedbackRows.length : undefined,
            },
          ]}
        />

        <div className="flex items-center gap-2.5">
          <span className="hidden sm:inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            {canSubmitToBackingBase ? (
              <Globe className="h-3.5 w-3.5" />
            ) : (
              <Lock className="h-3.5 w-3.5" />
            )}
            {canSubmitToBackingBase ? 'Accepting responses' : 'Read-only'}
          </span>
          {canViewBackingBase && (
            <Button variant="default" size="sm" onClick={openBackingBase}>
              <Database className="h-4 w-4" />
              Open in Base →
            </Button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6 lg:p-8 pb-24">
        {tab === 'builder' ? (
          <div className="max-w-3xl mx-auto space-y-4">
            {/* Banner */}
            <div className="rounded-lg border border-border border-t-2 border-t-rose-500 bg-card p-6">
              <span className="text-xs font-mono font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                First-Class Form · Synced with Base
              </span>
              <h2 className="mt-1 text-xl font-bold tracking-[-0.02em] text-foreground">{asset.title}</h2>
              <p className="mt-1.5 text-sm text-muted-foreground">
                Every submission automatically creates a record in{' '}
                {canViewBackingBase ? (
                  <button
                    type="button"
                    onClick={openBackingBase}
                    className="font-semibold text-primary hover:underline cursor-pointer"
                  >
                    {backingBase?.title ?? 'Linked Base'} (Base)
                  </button>
                ) : (
                  <span className="font-medium text-foreground">the linked Base table</span>
                )}
                .
              </p>
            </div>

            {/* Form Fields */}
            <div className="rounded-lg border border-border bg-card p-5 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-foreground">
                  Q1. Which Department are you submitting from? <span className="text-rose-500">*</span>
                </span>
                <span className="rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono text-muted-foreground">
                  Single Select
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
                {['Engineering', 'Product', 'Design', 'Operations'].map((d) => (
                  <div
                    key={d}
                    className="rounded-md border border-border bg-background/60 px-3 py-2 text-foreground/85"
                  >
                    {d}
                  </div>
                ))}
              </div>

              {/* Conditional Branching Logic Block */}
              <div className="mt-3 rounded-md border border-primary/25 bg-primary/[0.06] p-3.5 flex items-start gap-2.5">
                <GitBranch className="h-4 w-4 text-primary mt-0.5 shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-foreground">Conditional Branching Rule Active</p>
                  <p className="text-xs text-muted-foreground mt-0.5 font-mono">
                    IF Department == &ldquo;Design&rdquo; → JUMP TO Section 2 (UI &amp; Visual Feedback)
                  </p>
                </div>
              </div>
            </div>

            {/* Interactive Live Test Submission (writes to Base when authorized) */}
            <form
              onSubmit={handleTestSubmit}
              className="rounded-lg border border-border bg-card p-5 space-y-3.5"
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-foreground">
                  Try Live Submission (writes directly to Base Table)
                </span>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                  {canSubmitToBackingBase ? (
                    <>
                      <Plus className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Live Sync</span>
                    </>
                  ) : (
                    <>
                      <Lock className="h-3.5 w-3.5" />
                      Read-only
                    </>
                  )}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <Select
                  value={sampleDept}
                  onValueChange={setSampleDept}
                  options={DEPT_OPTIONS}
                  disabled={!canSubmitToBackingBase}
                  aria-label="Department"
                  className="w-full"
                />
                <input
                  type="text"
                  value={sampleTitle}
                  disabled={!canSubmitToBackingBase}
                  onChange={(e) => setSampleTitle(e.target.value)}
                  placeholder={
                    canSubmitToBackingBase
                      ? "Enter feedback headline (e.g. 'Add export to PDF')..."
                      : 'Edit permission on linked Base required to submit responses'
                  }
                  className="sm:col-span-2 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  variant="default"
                  size="md"
                  disabled={!canSubmitToBackingBase || !sampleTitle.trim()}
                >
                  <Send className="h-4 w-4" />
                  Submit Response to Base
                </Button>
              </div>
            </form>
          </div>
        ) : (
          <div className="max-w-4xl mx-auto space-y-5">
            {!canViewBackingBase ? (
              <div className="rounded-lg border border-border bg-card p-8 text-center space-y-2">
                <Lock className="h-6 w-6 text-muted-foreground mx-auto" />
                <p className="text-sm font-semibold text-foreground">
                  Response summary restricted
                </p>
                <p className="text-xs text-muted-foreground max-w-md mx-auto">
                  You do not have permission to view records in the backing Base table for this form.
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="rounded-lg border border-border bg-card p-4">
                    <p className="text-xs text-muted-foreground">Total Responses</p>
                    <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                      <NumberFlow value={feedbackRows.length} />
                    </p>
                  </div>
                  <div className="rounded-lg border border-border bg-card p-4">
                    <p className="text-xs text-muted-foreground">Avg. Satisfaction</p>
                    <p className="text-2xl font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-1 tabular-nums">
                      4.7 / 5.0
                    </p>
                  </div>
                  <div className="rounded-lg border border-border bg-card p-4 flex flex-col justify-between">
                    <p className="text-xs text-muted-foreground">Connected Table</p>
                    <button
                      type="button"
                      onClick={openBackingBase}
                      className="mt-1 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline cursor-pointer"
                    >
                      <Database className="h-4 w-4" />
                      Open Base Table →
                    </button>
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-card overflow-hidden">
                  <div className="px-4 py-3 border-b border-border text-sm font-semibold text-foreground">
                    Individual Responses (Live from Base)
                  </div>
                  <div className="divide-y divide-border">
                    {feedbackRows.map((row) => (
                      <div key={row.id} className="px-4 py-3 flex items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-semibold text-foreground">{row.title}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">{row.notes}</p>
                        </div>
                        <span className="shrink-0 rounded-md border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                          {row.department}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
