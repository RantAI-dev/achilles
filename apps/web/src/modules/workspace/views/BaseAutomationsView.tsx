import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  ArrowRight,
  Bell,
  Bot,
  CheckCircle2,
  Clock,
  MessageSquare,
  Play,
  Plus,
  Zap,
} from 'lucide-react';
import { useConversations } from '../../chat/state/useChat';
import { useAchilles } from '../../../store/AchillesContext';
import type { BaseAutomationRule, WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Switch } from '../../../components/ui/switch';

type ActionKind = BaseAutomationRule['actionKind'];

interface TriggerPreset {
  key: string;
  label: string;
  triggerField: BaseAutomationRule['triggerField'];
  triggerValue: string;
}

const TRIGGER_PRESETS: TriggerPreset[] = [
  {
    key: 'stage:Review',
    label: 'When Stage changes to Review',
    triggerField: 'stage',
    triggerValue: 'Review',
  },
  {
    key: 'stage:Done',
    label: 'When Stage changes to Done',
    triggerField: 'stage',
    triggerValue: 'Done',
  },
  {
    key: 'new_record:P0',
    label: 'When a P0 record is created',
    triggerField: 'new_record',
    triggerValue: 'P0',
  },
  {
    key: 'new_record:Any',
    label: 'When any record is created',
    triggerField: 'new_record',
    triggerValue: 'Any',
  },
];

const ACTION_OPTIONS: SelectOption<ActionKind>[] = [
  { value: 'chat_channel', label: 'Post summary to a chat channel' },
  { value: 'create_task', label: 'Create follow-up task in My Tasks' },
  { value: 'notify_owner', label: 'Notify the record owner' },
];

function triggerLabelFor(rule: BaseAutomationRule): string {
  const preset = TRIGGER_PRESETS.find(
    (p) => p.triggerField === rule.triggerField && p.triggerValue === rule.triggerValue
  );
  return preset?.label ?? `${rule.triggerField} = ${rule.triggerValue}`;
}

function actionIcon(kind: ActionKind) {
  switch (kind) {
    case 'chat_channel':
      return MessageSquare;
    case 'create_task':
      return CheckCircle2;
    case 'notify_owner':
      return Bell;
  }
}

export interface BaseAutomationsViewProps {
  asset: WorkspaceAsset;
  canEdit?: boolean;
}

export const BaseAutomationsView: React.FC<BaseAutomationsViewProps> = ({
  asset,
  canEdit = true,
}) => {
  const {
    baseAutomations,
    addBaseAutomation,
    toggleBaseAutomation,
    runBaseAutomation,
  } = useAchilles();
  const { data: conversations = [] } = useConversations();

  const [builderOpen, setBuilderOpen] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [triggerKey, setTriggerKey] = useState(TRIGGER_PRESETS[0].key);
  const [actionKind, setActionKind] = useState<ActionKind>('chat_channel');
  const [targetChannelId, setTargetChannelId] = useState('');

  const rules = useMemo(
    () => baseAutomations.filter((r) => r.baseAssetId === asset.id),
    [baseAutomations, asset.id]
  );

  // Group channels the current user can see. Direct messages are not valid targets.
  const targetChannelOptions = useMemo<SelectOption[]>(
    () =>
      conversations
        .filter((c) => c.kind === 'channel')
        .map((c) => ({ value: c.id, label: c.name ?? 'Channel' })),
    [conversations]
  );
  // Fall back to the first visible channel when the stored choice is no longer valid.
  const effectiveTargetChannelId = targetChannelOptions.some((o) => o.value === targetChannelId)
    ? targetChannelId
    : (targetChannelOptions[0]?.value ?? '');

  const activeCount = rules.filter((r) => r.enabled).length;
  const totalExecutions = rules.reduce((sum, r) => sum + r.executions, 0);

  const resetBuilder = () => {
    setRuleName('');
    setTriggerKey(TRIGGER_PRESETS[0].key);
    setActionKind('chat_channel');
    setTargetChannelId('');
  };

  const handleCreateRule = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const trimmed = ruleName.trim();
    if (!trimmed) return;
    if (actionKind === 'chat_channel' && !effectiveTargetChannelId) return;

    const preset = TRIGGER_PRESETS.find((p) => p.key === triggerKey) ?? TRIGGER_PRESETS[0];
    const targetChannel = conversations.find((c) => c.id === effectiveTargetChannelId);
    const actionDescription =
      actionKind === 'chat_channel'
        ? `Post summary to ${targetChannel?.name ?? 'chat'}`
        : actionKind === 'create_task'
          ? 'Create follow-up task in My Tasks'
          : 'Notify the record owner';

    const created = addBaseAutomation({
      baseAssetId: asset.id,
      name: trimmed,
      triggerField: preset.triggerField,
      triggerValue: preset.triggerValue,
      actionKind,
      targetChannelId: actionKind === 'chat_channel' ? effectiveTargetChannelId : undefined,
      actionDescription,
      enabled: true,
    });
    if (!created) return;
    resetBuilder();
    setBuilderOpen(false);
  };

  const canSaveRule =
    ruleName.trim().length > 0 && (actionKind !== 'chat_channel' || effectiveTargetChannelId !== '');

  return (
    <div className="max-w-5xl mx-auto space-y-5">
      {/* Header Summary Card */}
      <div className="rounded-xl border border-border bg-card p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary">
              <Zap className="h-4 w-4" />
            </span>
            <h2 className="text-base font-semibold text-foreground">No-Code Base Automations</h2>
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-mono font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
              {activeCount} Active
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Trigger live cross-module workflows across Chat, My Tasks, and notifications when records in{' '}
            <span className="font-medium text-foreground">{asset.title}</span> change.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="hidden sm:flex items-center gap-4 rounded-lg border border-border bg-muted/35 px-3.5 py-2 text-xs">
            <div>
              <span className="text-muted-foreground">Total Rules</span>
              <p className="font-mono font-semibold text-foreground tabular-nums">
                <NumberFlow value={rules.length} />
              </p>
            </div>
            <div className="h-6 w-px bg-border" />
            <div>
              <span className="text-muted-foreground">Executions</span>
              <p className="font-mono font-semibold text-foreground tabular-nums">
                <NumberFlow value={totalExecutions} />
              </p>
            </div>
          </div>
          {canEdit && (
            <Button
              variant={builderOpen ? 'outline' : 'default'}
              size="md"
              onClick={() => setBuilderOpen((v) => !v)}
            >
              <Plus className="h-4 w-4" />
              New Automation
            </Button>
          )}
        </div>
      </div>

      {/* Inline + New Automation Builder Card */}
      {canEdit && builderOpen && (
        <form
          onSubmit={handleCreateRule}
          className="rounded-xl border border-primary/35 bg-card p-5 space-y-4 shadow-xs"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-primary" />
              <h3 className="text-sm font-semibold text-foreground">Create Automation Rule</h3>
            </div>
            <span className="text-xs text-muted-foreground">When Trigger → Execute Action</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-muted-foreground">Rule Name</label>
              <input
                type="text"
                autoFocus
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                placeholder="e.g. Notify Product on Form Intake"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-muted-foreground">Trigger</label>
              <Select
                value={triggerKey}
                onValueChange={setTriggerKey}
                options={TRIGGER_PRESETS.map((p) => ({ value: p.key, label: p.label }))}
                aria-label="Automation trigger"
                className="w-full"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-muted-foreground">Action</label>
              <Select
                value={actionKind}
                onValueChange={setActionKind}
                options={ACTION_OPTIONS}
                aria-label="Automation action"
                className="w-full"
              />
            </div>
          </div>

          {actionKind === 'chat_channel' && (
            <div className="space-y-1.5 md:w-1/3">
              <label className="block text-xs font-medium text-muted-foreground">Target channel</label>
              {targetChannelOptions.length > 0 ? (
                <Select
                  value={effectiveTargetChannelId}
                  onValueChange={setTargetChannelId}
                  options={targetChannelOptions}
                  aria-label="Target chat channel"
                  className="w-full"
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  You are not a member of any group channel. Join one to post from this automation.
                </p>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setBuilderOpen(false);
                resetBuilder();
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSaveRule}>
              Save Rule
            </Button>
          </div>
        </form>
      )}

      {/* Automation Rule List */}
      <div className="space-y-3">
        {rules.length === 0 && (
          <div className="rounded-xl border border-dashed border-border bg-card/60 p-6 text-center text-sm text-muted-foreground">
            No automations for this Base yet.
          </div>
        )}
        {rules.map((rule) => {
          const ActionIcon = actionIcon(rule.actionKind);
          return (
            <div
              key={rule.id}
              className={`rounded-xl border bg-card p-4 sm:p-5 transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                rule.enabled
                  ? 'border-border hover:border-primary/35'
                  : 'border-border/75 bg-muted/20'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-2.5 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Switch
                      checked={rule.enabled}
                      disabled={!canEdit}
                      onCheckedChange={() => toggleBaseAutomation(rule.id)}
                      aria-label={`Toggle ${rule.name}`}
                    />
                    <h3 className="text-sm font-semibold text-foreground">{rule.name}</h3>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        rule.enabled
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-muted text-muted-foreground'
                      }`}
                    >
                      {rule.enabled ? 'Active' : 'Paused'}
                    </span>
                  </div>

                  {/* Trigger -> Action Pills */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-800 dark:text-amber-300">
                      <Zap className="h-3.5 w-3.5 shrink-0" />
                      <span>{triggerLabelFor(rule)}</span>
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/25 bg-primary/10 px-2.5 py-1 font-medium text-primary">
                      <ActionIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>{rule.actionDescription}</span>
                    </span>
                  </div>
                </div>

                {/* Right Controls: Stats + Test Run */}
                <div className="flex items-center gap-3 shrink-0">
                  <div className="text-right text-xs text-muted-foreground space-y-0.5">
                    <p className="font-mono tabular-nums font-medium text-foreground">
                      <NumberFlow value={rule.executions} /> runs
                    </p>
                    <p className="inline-flex items-center justify-end gap-1">
                      <Clock className="h-3 w-3" />
                      <span>{rule.lastTriggered}</span>
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canEdit}
                    onClick={() => runBaseAutomation(rule.id)}
                    className="gap-1.5"
                  >
                    <Play className="h-3.5 w-3.5 text-primary" />
                    Test Run
                  </Button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
