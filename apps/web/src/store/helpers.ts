import type { BaseRecord, BaseTemplateDefinition } from '../types/achilles';
import type { NavSnapshot } from './types';

let uniqueIdCounter = 0;

export function createUniqueId(prefix: string): string {
  uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${Date.now()}-${uniqueIdCounter}-${rand}`;
}

export function nowTimeStr(): string {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function buildTemplateRecords(
  templateDef: BaseTemplateDefinition | undefined,
  tableId: string,
  fallbackOwnerId: string,
  validUserIds: Set<string>
): BaseRecord[] {
  const ts = `${Date.now()}-${(uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000)}`;
  if (!templateDef || templateDef.records.length === 0) {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Sample Item 1',
        ownerId: fallbackOwnerId,
        department: 'Product',
        stage: 'Backlog',
        priority: 'P1',
        budget: 0,
        targetDate: '2026-12-10',
        notes: 'Click to edit details, assign owners, or run Copilot AI Fill.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  return templateDef.records.map((rec, idx) => ({
    id: `rec-${ts}-${idx + 1}`,
    tableId,
    title: rec.title,
    ownerId: rec.ownerId && validUserIds.has(rec.ownerId) ? rec.ownerId : fallbackOwnerId,
    department: rec.department,
    stage: rec.stage,
    priority: rec.priority,
    budget: rec.budget,
    targetDate: rec.targetDate,
    notes: rec.notes,
    aiFieldSummary: rec.aiFieldSummary,
    aiFilled: rec.aiFilled,
    ...(typeof rec.score === 'number' ? { score: rec.score } : {}),
  }));
}

export const MAX_NAV_HISTORY = 50;

export function snapshotsEqual(a: NavSnapshot, b: NavSnapshot): boolean {
  return (
    a.appMode === b.appMode &&
    a.docsTab === b.docsTab &&
    a.activeModule === b.activeModule &&
    a.activeChannelId === b.activeChannelId &&
    a.homeInConversation === b.homeInConversation &&
    a.activeAssetId === b.activeAssetId &&
    a.selectedSpaceId === b.selectedSpaceId &&
    a.driveSection === b.driveSection &&
    a.taskScope === b.taskScope &&
    a.activeProjectId === b.activeProjectId &&
    a.activeProjectScope === b.activeProjectScope &&
    a.adminTab === b.adminTab &&
    a.contactsTab === b.contactsTab &&
    a.activeAgentId === b.activeAgentId &&
    a.activeAgentsView === b.activeAgentsView &&
    a.activeAgentDetailTab === b.activeAgentDetailTab
  );
}
