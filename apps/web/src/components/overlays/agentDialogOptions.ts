import type {
  AgentAccentTone,
  AgentIconId,
  AgentToolId,
  AgentVisibility,
} from '../../types/achilles';

export const VISIBILITY_LABELS: Record<AgentVisibility, string> = {
  personal: 'Personal (Only me)',
  team: 'Team (Team members)',
  organization: 'Organization (All internal)',
  project: 'Project (Project members)',
};

export const ICON_OPTIONS: { value: AgentIconId; label: string }[] = [
  { value: 'bot', label: 'Assistant' },
  { value: 'book-open', label: 'Policy & Docs' },
  { value: 'clipboard-list', label: 'Operations' },
  { value: 'bug', label: 'Engineering' },
  { value: 'receipt', label: 'Finance' },
  { value: 'pen-line', label: 'Writing' },
  { value: 'compass', label: 'Project Pilot' },
];

export const TONE_OPTIONS: { value: AgentAccentTone; label: string; swatch: string }[] = [
  { value: 'blue', label: 'Blue', swatch: 'bg-blue-500/80' },
  { value: 'emerald', label: 'Emerald', swatch: 'bg-emerald-500/80' },
  { value: 'teal', label: 'Teal', swatch: 'bg-teal-500/80' },
  { value: 'amber', label: 'Amber', swatch: 'bg-amber-500/80' },
  { value: 'sky', label: 'Sky', swatch: 'bg-sky-500/80' },
  { value: 'rose', label: 'Rose', swatch: 'bg-rose-500/80' },
  { value: 'slate', label: 'Neutral', swatch: 'bg-slate-500/80' },
];

export const TOOL_OPTIONS: { id: AgentToolId; label: string; hint: string }[] = [
  { id: 'search_workspace', label: 'Search Workspace', hint: 'Docs, wikis & Drive' },
  { id: 'search_tasks', label: 'Search Tasks', hint: 'Issues & blockers' },
  { id: 'search_meetings', label: 'Search Meetings', hint: 'Notes & action items' },
  { id: 'search_approvals', label: 'Search Approvals', hint: 'Requests & reviews' },
  { id: 'query_base', label: 'Query Base', hint: 'Structured tables' },
  { id: 'create_task', label: 'Create Task', hint: 'Confirm before write' },
  { id: 'draft_email', label: 'Draft Email', hint: 'Compose drafts' },
  { id: 'summarize_thread', label: 'Summarize Thread', hint: 'Channel recaps' },
];

export function slugifyHandle(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'custom-agent'
  );
}
