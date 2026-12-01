import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  MessageSquare,
  Play,
  Plus,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type { BaseRecord, WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Switch } from '../../../components/ui/switch';

type AutomationActionKind = 'chat_product' | 'create_p0_task' | 'ai_fill' | 'chat_general';

interface BaseAutomationRule {
  id: string;
  name: string;
  active: boolean;
  triggerLabel: string;
  actionLabel: string;
  actionKind: AutomationActionKind;
  executions: number;
  lastRun: string;
  builtIn?: boolean;
}

const TRIGGER_OPTIONS: SelectOption[] = [
  { value: 'When Stage changes to Review', label: 'When Stage changes to Review' },
  { value: 'When a P0 - Critical record is created', label: 'When a P0 - Critical record is created' },
  { value: 'When AI Summary is empty', label: 'When AI Summary is empty' },
  { value: 'When a new record is submitted via Form', label: 'When a new record is submitted via Form' },
  { value: 'When Budget exceeds $50,000', label: 'When Budget exceeds $50,000' },
];

const ACTION_OPTIONS: SelectOption<AutomationActionKind>[] = [
  { value: 'chat_product', label: 'Send summary card to Product Team chat' },
  { value: 'create_p0_task', label: 'Create high-priority task in My Tasks' },
  { value: 'ai_fill', label: 'Run AI Summarize across unfilled records' },
  { value: 'chat_general', label: 'Post status update to General chat' },
];

function createDefaultRules(): BaseAutomationRule[] {
  return [
    {
      id: 'auto-review-chat',
      name: 'Review Alert to Chat',
      active: true,
      triggerLabel: 'When Stage changes to Review',
      actionLabel: 'Send summary card to Product Team chat',
      actionKind: 'chat_product',
      executions: 14,
      lastRun: '18m ago',
      builtIn: true,
    },
    {
      id: 'auto-p0-task',
      name: 'P0 Auto-Task Sync',
      active: true,
      triggerLabel: 'When a P0 - Critical record is created',
      actionLabel: 'Create high-priority task in My Tasks',
      actionKind: 'create_p0_task',
      executions: 9,
      lastRun: '2h ago',
      builtIn: true,
    },
    {
      id: 'auto-ai-enrichment',
      name: 'Auto AI Enrichment',
      active: false,
      triggerLabel: 'When AI Summary is empty',
      actionLabel: 'Run AI Summarize across unfilled records',
      actionKind: 'ai_fill',
      executions: 6,
      lastRun: 'Yesterday',
      builtIn: true,
    },
  ];
}

function actionIcon(kind: AutomationActionKind) {
  switch (kind) {
    case 'chat_product':
    case 'chat_general':
      return MessageSquare;
    case 'create_p0_task':
      return CheckCircle2;
    case 'ai_fill':
      return Sparkles;
  }
}

export interface BaseAutomationsViewProps {
  asset: WorkspaceAsset;
  rows: BaseRecord[];
}

export const BaseAutomationsView: React.FC<BaseAutomationsViewProps> = ({ asset, rows }) => {
  const { sendMessage, addTask, runAiFillOnBase, getUserById, showToast } = useAchilles();

  const [rulesByAsset, setRulesByAsset] = useState<Record<string, BaseAutomationRule[]>>({});
  const [builderOpen, setBuilderOpen] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [triggerValue, setTriggerValue] = useState(TRIGGER_OPTIONS[0].value);
  const [actionKind, setActionKind] = useState<AutomationActionKind>('chat_product');

  const rules = useMemo(
    () => rulesByAsset[asset.id] ?? createDefaultRules(),
    [rulesByAsset, asset.id]
  );

  const updateRulesForAsset = (updater: (prev: BaseAutomationRule[]) => BaseAutomationRule[]) => {
    setRulesByAsset((prev) => {
      const current = prev[asset.id] ?? createDefaultRules();
      return { ...prev, [asset.id]: updater(current) };
    });
  };

  const activeCount = rules.filter((r) => r.active).length;
  const totalExecutions = rules.reduce((sum, r) => sum + r.executions, 0);

  const handleToggleRule = (ruleId: string, nextActive: boolean) => {
    updateRulesForAsset((prev) =>
      prev.map((r) => (r.id === ruleId ? { ...r, active: nextActive } : r))
    );
    const target = rules.find((r) => r.id === ruleId);
    if (target) {
      showToast(
        nextActive ? `Automation enabled` : `Automation paused`,
        `"${target.name}" is now ${nextActive ? 'active' : 'paused'}.`,
        'info'
      );
    }
  };

  const handleTestRun = (rule: BaseAutomationRule) => {
    const ownerName = getUserById(asset.ownerId).name;
    if (rule.actionKind === 'chat_product' || rule.actionKind === 'chat_general') {
      const channelId = rule.actionKind === 'chat_general' ? 'ch-general' : 'ch-product';
      const channelLabel = rule.actionKind === 'chat_general' ? 'General' : 'Product Team';
      const reviewRows = rows.filter((r) => r.stage === 'Review');
      const sample = reviewRows[0] ?? rows[0];
      const summaryLine = sample
        ? `Automation "${rule.name}" · "${sample.title}" (${sample.stage}, ${sample.priority}) — ${reviewRows.length} in Review across ${rows.length} records.`
        : `Automation "${rule.name}" triggered from ${asset.title}.`;

      sendMessage(channelId, summaryLine, false, {
        assetId: asset.id,
        title: asset.title,
        type: 'base',
        ownerName,
        updatedAt: 'Just now',
      });
      showToast(
        `Test Run: ${rule.name}`,
        `Posted summary card to ${channelLabel} chat.`,
        'success'
      );
    } else if (rule.actionKind === 'create_p0_task') {
      const p0Row = rows.find((r) => r.priority === 'P0') ?? rows[0];
      const taskTitle = p0Row
        ? `[P0] ${p0Row.title}`
        : `[${asset.title}] Review critical initiative`;
      addTask({
        title: taskTitle,
        priority: 'urgent',
        sourceType: 'base',
        sourceLabel: asset.title,
        sourceModule: 'workspace',
        sourceEntityId: asset.id,
        notes: `Created via Base Automation "${rule.name}" (${asset.title}).`,
      });
      showToast(
        `Test Run: ${rule.name}`,
        `High-priority task "${taskTitle}" created in My Tasks.`,
        'success'
      );
    } else if (rule.actionKind === 'ai_fill') {
      runAiFillOnBase(asset.id);
    }

    updateRulesForAsset((prev) =>
      prev.map((r) =>
        r.id === rule.id ? { ...r, executions: r.executions + 1, lastRun: 'Just now' } : r
      )
    );
  };

  const handleCreateRule = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = ruleName.trim();
    if (!trimmed) return;
    const actionOpt = ACTION_OPTIONS.find((o) => o.value === actionKind) ?? ACTION_OPTIONS[0];
    const newRule: BaseAutomationRule = {
      id: `auto-${Date.now()}`,
      name: trimmed,
      active: true,
      triggerLabel: triggerValue,
      actionLabel: actionOpt.label,
      actionKind,
      executions: 0,
      lastRun: 'Never',
    };
    updateRulesForAsset((prev) => [newRule, ...prev]);
    setRuleName('');
    setTriggerValue(TRIGGER_OPTIONS[0].value);
    setActionKind('chat_product');
    setBuilderOpen(false);
    showToast('Automation rule saved', `"${trimmed}" is active and ready to test.`, 'success');
  };

  return (
    <div className="max-w-5xl mx-auto space-y-5">
      {/* Header Summary Card */}
      <div className="rounded-xl border border-border bg-card p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary">
              <Zap className="h-4 w-4" />
            </span>
            <h2 className="text-base font-semibold text-foreground">
              No-Code Base Automations
            </h2>
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-mono font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
              {activeCount} Active
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Trigger live cross-module workflows across Chat, My Tasks, and Copilot AI Fields when records in{' '}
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
          <Button
            variant={builderOpen ? 'outline' : 'default'}
            size="sm"
            onClick={() => setBuilderOpen((v) => !v)}
          >
            <Plus className="h-4 w-4" />
            New Automation
          </Button>
        </div>
      </div>

      {/* Inline + New Automation Builder Card */}
      {builderOpen && (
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
                value={triggerValue}
                onValueChange={setTriggerValue}
                options={TRIGGER_OPTIONS}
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

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setBuilderOpen(false);
                setRuleName('');
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!ruleName.trim()}>
              Save Rule
            </Button>
          </div>
        </form>
      )}

      {/* Automation Rule List */}
      <div className="space-y-3">
        {rules.map((rule) => {
          const ActionIcon = actionIcon(rule.actionKind);
          return (
            <div
              key={rule.id}
              className={`rounded-xl border bg-card p-4 sm:p-5 transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                rule.active
                  ? 'border-border hover:border-primary/35'
                  : 'border-border/75 bg-muted/20'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-2.5 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Switch
                      checked={rule.active}
                      onCheckedChange={(checked) => handleToggleRule(rule.id, checked)}
                      aria-label={`Toggle ${rule.name}`}
                    />
                    <h3 className="text-sm font-semibold text-foreground">{rule.name}</h3>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        rule.active
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-muted text-muted-foreground'
                      }`}
                    >
                      {rule.active ? 'Active' : 'Paused'}
                    </span>
                  </div>

                  {/* Trigger -> Action Pills */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-800 dark:text-amber-300">
                      <Zap className="h-3.5 w-3.5 shrink-0" />
                      <span>{rule.triggerLabel}</span>
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/25 bg-primary/10 px-2.5 py-1 font-medium text-primary">
                      <ActionIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>{rule.actionLabel}</span>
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
                      <span>{rule.lastRun}</span>
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleTestRun(rule)}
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
