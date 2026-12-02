import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Cpu,
  Eye,
  FileSearch,
  FolderKanban,
  Globe,
  KeyRound,
  Layers,
  Lock,
  Plus,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { canAccessAdminConsole, isOrgAdmin } from '../../lib/permissions';
import { formatHour, formatShortDate, formatWorkingDaysLabel } from '../../lib/schedule';
import { CreateSpaceDialog } from '../../components/overlays/CreateSpaceDialog';
import { ManageTeamDialog } from '../../components/overlays/ManageTeamDialog';
import { SpaceSettingsDialog } from '../../components/overlays/SpaceSettingsDialog';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/SearchInput';
import { Select, type SelectOption } from '../../components/ui/select';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import { Switch } from '../../components/ui/switch';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type {
  AiProviderMode,
  CompanyHoliday,
  OrganizationCalendarSettings,
  SpaceCreationPolicy,
} from '../../types/achilles';

const AUDIT_CATEGORY_OPTIONS = [
  { value: 'ALL', label: 'All Events' },
  { value: 'AI_RAG', label: 'AI Copilot' },
  { value: 'DLP', label: 'DLP' },
  { value: 'APPROVAL', label: 'Approvals' },
  { value: 'PERMISSION', label: 'Permissions' },
  { value: 'AUTH', label: 'Sign-In' },
];

const SPACE_CREATION_POLICY_OPTIONS: SelectOption<SpaceCreationPolicy>[] = [
  { value: 'admins_and_leads', label: 'Admins & Team Leads (Recommended)' },
  { value: 'all_members', label: 'All Workspace Members' },
  { value: 'admins_only', label: 'Org Admins Only' },
];

function slugifyHandle(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

const WORKING_DAY_OPTIONS: { day: number; label: string }[] = [
  { day: 0, label: 'Sun' },
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
];

const WORK_START_HOURS = [7, 8, 9, 10, 11];
const WORK_END_HOURS = [16, 17, 18, 19, 20, 21];

const WEEK_START_OPTIONS: SelectOption<string>[] = [
  { value: '1', label: 'Monday' },
  { value: '0', label: 'Sunday' },
];

const HOLIDAY_KIND_OPTIONS: SelectOption<string>[] = [
  { value: 'public', label: 'Public Holiday' },
  { value: 'company', label: 'Company Off' },
];

const FIELD_INPUT_CLASS =
  'w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 disabled:opacity-60';

function hourOptions(hours: number[], current: number): SelectOption<string>[] {
  // Keep a stored value selectable even when it falls outside the preset list.
  const unique = Array.from(new Set([...hours, current])).sort((a, b) => a - b);
  return unique.map((h) => ({ value: String(h), label: formatHour(h) }));
}

function formatHolidayDate(iso: string): string {
  return `${formatShortDate(iso)}, ${iso.slice(0, 4)}`;
}

interface CalendarSettingsCardProps {
  organizationName: string;
  settings: OrganizationCalendarSettings;
  canEdit: boolean;
  onUpdate: (patch: Partial<OrganizationCalendarSettings>) => boolean;
}

const CalendarSettingsCard: React.FC<CalendarSettingsCardProps> = ({
  organizationName,
  settings,
  canEdit,
  onUpdate,
}) => {
  const [holidayDate, setHolidayDate] = useState('');
  const [holidayName, setHolidayName] = useState('');
  const [holidayKind, setHolidayKind] = useState<string>('public');

  const sortedHolidays = useMemo(
    () => [...settings.holidays].sort((a, b) => a.date.localeCompare(b.date)),
    [settings.holidays]
  );

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    settings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [settings.holidays]);
  const duplicateDate =
    holidayDate !== '' && settings.holidays.some((h) => h.date === holidayDate);
  const canAddHoliday =
    canEdit && holidayDate !== '' && holidayName.trim() !== '' && !duplicateDate;

  const toggleWorkingDay = (day: number) => {
    const isActive = settings.workingDays.includes(day);
    if (isActive && settings.workingDays.length === 1) return;
    const next = isActive
      ? settings.workingDays.filter((d) => d !== day)
      : [...settings.workingDays, day].sort((a, b) => a - b);
    onUpdate({ workingDays: next });
  };

  const removeHoliday = (id: string) => {
    onUpdate({ holidays: settings.holidays.filter((h) => h.id !== id) });
  };

  const addHoliday = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAddHoliday) return;
    const added = onUpdate({
      holidays: [
        ...settings.holidays,
        {
          id: `hol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          date: holidayDate,
          name: holidayName.trim(),
          kind: holidayKind === 'public' ? 'public' : 'company',
        },
      ],
    });
    if (added) {
      setHolidayDate('');
      setHolidayName('');
      setHolidayKind('public');
    }
  };

  return (
    <section
      aria-labelledby="calendar-settings-title"
      className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs"
    >
      <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 id="calendar-settings-title" className="text-sm font-semibold text-foreground">
            Calendar, Working Hours &amp; Holidays
          </h2>
          <p className="text-xs text-muted-foreground">
            Applies to every calendar, meeting picker and schedule view in {organizationName}
          </p>
        </div>
        {!canEdit && (
          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground">
            Read only
          </span>
        )}
      </div>

      <div className="p-4 space-y-5">
        <div className="space-y-2">
          <span className="text-xs font-medium text-foreground block">Working days</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Working days">
            {WORKING_DAY_OPTIONS.map(({ day, label }) => {
              const active = settings.workingDays.includes(day);
              const locked = active && settings.workingDays.length === 1;
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={active}
                  disabled={!canEdit || locked}
                  title={locked ? 'At least one working day is required' : undefined}
                  onClick={() => toggleWorkingDay(day)}
                  className={`h-8 min-w-[3.25rem] px-3 rounded-full border text-xs font-medium cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    active
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground hover:border-primary/40'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {formatWorkingDaysLabel(settings.workingDays)}. At least one working day stays selected.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Work start</span>
            <Select
              value={String(settings.workStartHour)}
              onValueChange={(v) => onUpdate({ workStartHour: Number(v) })}
              options={hourOptions(WORK_START_HOURS, settings.workStartHour)}
              disabled={!canEdit}
              aria-label="Work start"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Work end</span>
            <Select
              value={String(settings.workEndHour)}
              onValueChange={(v) => onUpdate({ workEndHour: Number(v) })}
              options={hourOptions(WORK_END_HOURS, settings.workEndHour)}
              disabled={!canEdit}
              aria-label="Work end"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Week starts on</span>
            <Select
              value={String(settings.weekStartsOn)}
              onValueChange={(v) => onUpdate({ weekStartsOn: v === '0' ? 0 : 1 })}
              options={WEEK_START_OPTIONS}
              disabled={!canEdit}
              aria-label="Week starts on"
              className="w-full"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Company &amp; public holidays</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {sortedHolidays.length} configured
            </span>
          </div>

          <div className="rounded-md border border-border divide-y divide-border">
            {sortedHolidays.length === 0 ? (
              <p className="px-3 py-3 text-xs text-muted-foreground">
                No holidays yet. Add one below.
              </p>
            ) : (
              sortedHolidays.map((h) => (
                <div key={h.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-36 shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatHolidayDate(h.date)}
                  </span>
                  <span className="flex-1 min-w-0 truncate text-sm text-foreground">{h.name}</span>
                  <span
                    className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                      h.kind === 'public'
                        ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {h.kind === 'public' ? 'Public' : 'Company'}
                  </span>
                  <Button
                    variant="ghost"
                    size="iconSm"
                    aria-label={`Remove ${h.name}`}
                    disabled={!canEdit}
                    onClick={() => removeHoliday(h.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={addHoliday}
            className="grid grid-cols-1 md:grid-cols-[9.5rem_minmax(0,1fr)_10.5rem_auto] gap-2 items-end pt-1"
          >
            <div className="space-y-1">
              <span className="text-[11px] text-muted-foreground block">Date</span>
              <DatePicker
                value={holidayDate}
                onValueChange={setHolidayDate}
                size="sm"
                disabled={!canEdit}
                weekStartsOn={settings.weekStartsOn}
                workingDays={settings.workingDays}
                holidayByDate={holidayByDate}
                aria-label="Holiday date"
                className="w-full"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="holiday-name" className="text-[11px] text-muted-foreground block">
                Name
              </label>
              <input
                id="holiday-name"
                type="text"
                required
                value={holidayName}
                onChange={(e) => setHolidayName(e.target.value)}
                disabled={!canEdit}
                placeholder="Holiday name"
                className={FIELD_INPUT_CLASS}
              />
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-muted-foreground block">Type</span>
              <Select
                value={holidayKind}
                onValueChange={setHolidayKind}
                options={HOLIDAY_KIND_OPTIONS}
                disabled={!canEdit}
                aria-label="Holiday type"
                className="w-full"
              />
            </div>
            <Button type="submit" size="sm" disabled={!canAddHoliday}>
              <Plus className="h-3.5 w-3.5" />
              Add Holiday
            </Button>
          </form>
          {duplicateDate && (
            <p className="text-[11px] text-destructive">
              A holiday is already set for this date. Remove it first to replace it.
            </p>
          )}
        </div>
      </div>
    </section>
  );
};

export const AdminModule: React.FC = () => {
  const {
    organization,
    currentUser,
    users,
    teams,
    updateOrganizationCalendarSettings,
    createTeam,
    spaces,
    spaceCreationPolicy,
    setSpaceCreationPolicy,
    assets,
    projects,
    agents,
    toggleAgentStatus,
    openAgentsDirectory,
    openAgent,
    setActiveModule,
    setDriveSection,
    setSelectedSpaceId,
    setActiveAssetId,
    adminTab,
    setAdminTab,
    watermarkEnabled,
    setWatermarkEnabled,
    dlpBlockDownload,
    setDlpBlockDownload,
    dlpBlockCopy,
    setDlpBlockCopy,
    aiProvider,
    setAiProvider,
    aiExcludedFolders,
    toggleAiExcludedFolder,
    auditLogs,
    getUserById,
  } = useAchilles();

  const [auditQuery, setAuditQuery] = useState('');
  const [auditCategory, setAuditCategory] = useState<string>('ALL');

  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [managingTeamId, setManagingTeamId] = useState<string | null>(null);
  const [managingSpaceId, setManagingSpaceId] = useState<string | null>(null);
  const [createTeamOpen, setCreateTeamOpen] = useState(false);
  const [teamName, setTeamName] = useState('');
  const [teamHandle, setTeamHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const [teamDescription, setTeamDescription] = useState('');
  const [teamLeadId, setTeamLeadId] = useState<string>(currentUser.id);
  const [autoCreateSpace, setAutoCreateSpace] = useState(true);

  const managingTeam = useMemo(
    () => (managingTeamId ? teams.find((t) => t.id === managingTeamId) ?? null : null),
    [teams, managingTeamId]
  );

  const managingSpace = useMemo(
    () => (managingSpaceId ? spaces.find((s) => s.id === managingSpaceId) ?? null : null),
    [spaces, managingSpaceId]
  );

  const userSelectOptions = useMemo<SelectOption[]>(
    () => users.map((u) => ({ value: u.id, label: `${u.name} · ${u.role}` })),
    [users]
  );

  const filteredLogs = useMemo(() => {
    const q = auditQuery.trim().toLowerCase();
    return auditLogs.filter((log) => {
      if (auditCategory !== 'ALL' && log.category !== auditCategory) return false;
      if (!q) return true;
      return (
        log.action.toLowerCase().includes(q) ||
        log.target.toLowerCase().includes(q) ||
        log.detail.toLowerCase().includes(q)
      );
    });
  }, [auditLogs, auditQuery, auditCategory]);

  const excludedCount = aiExcludedFolders.filter((f) => f.excluded).length;
  const teamOwnedProjectsCount = projects.filter((p) => Boolean(p.ownerTeamId)).length;

  const jumpToSpace = (spaceId: string) => {
    setSelectedSpaceId(spaceId);
    setDriveSection('wiki');
    setActiveAssetId(null);
    setActiveModule('workspace');
  };

  const resetCreateTeamForm = () => {
    setTeamName('');
    setTeamHandle('');
    setHandleEdited(false);
    setTeamDescription('');
    setTeamLeadId(currentUser.id);
    setAutoCreateSpace(true);
  };

  const handleCreateTeamSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim()) return;
    const resolvedHandle = slugifyHandle(teamHandle || teamName) || `team-${teams.length + 1}`;
    const memberIds = Array.from(new Set([teamLeadId, currentUser.id]));
    createTeam({
      name: teamName.trim(),
      handle: resolvedHandle,
      description: teamDescription.trim(),
      leadId: teamLeadId,
      memberIds,
      autoCreateSpace,
    });
    setCreateTeamOpen(false);
    resetCreateTeamForm();
  };

  if (!canAccessAdminConsole(currentUser)) {
    return (
      <div className="h-full flex items-center justify-center bg-muted/25 p-6">
        <div className="max-w-sm rounded-xl border border-border bg-card p-6 text-center space-y-3 shadow-2xs">
          <div className="mx-auto h-10 w-10 rounded-full border border-border bg-muted/60 text-muted-foreground flex items-center justify-center">
            <Lock className="h-4 w-4" />
          </div>
          <div className="space-y-1">
            <h1 className="text-base font-semibold text-foreground">Admin Console Restricted</h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Only Organization Admins can view or modify workspace security, teams, and audit policies.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setActiveModule('home')}>
            Back to Home
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        {adminTab === 'teams' && (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <Users className="h-5 w-5 text-primary shrink-0" />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                Teams &amp; Spaces
              </h1>
              <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                {teams.length}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                variant="outline"
                size="md"
                onClick={() => setCreateSpaceOpen(true)}
              >
                <Layers className="h-4 w-4" />
                New Space
              </Button>
              <Button
                variant="default"
                size="md"
                onClick={() => {
                  resetCreateTeamForm();
                  setCreateTeamOpen(true);
                }}
              >
                <Plus className="h-4 w-4" />
                <span>New Team</span>
              </Button>
            </div>
          </>
        )}

        {adminTab === 'dlp' && (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <ShieldAlert className="h-5 w-5 text-primary shrink-0" />
              <div className="min-w-0">
                <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                  Security &amp; Data Loss Prevention
                </h1>
              </div>
            </div>
            <span className="rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium text-muted-foreground shrink-0">
              Enterprise DLP Controls
            </span>
          </>
        )}

        {adminTab === 'sso' && (
          <div className="flex items-center gap-2.5 min-w-0">
            <KeyRound className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              Identity, SSO &amp; Directory Sync
            </h1>
          </div>
        )}

        {adminTab === 'ai_gov' && (
          <div className="flex items-center gap-2.5 min-w-0">
            <Cpu className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              AI Governance &amp; Model Routing
            </h1>
            <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
              {aiExcludedFolders.length}
            </span>
          </div>
        )}

        {adminTab === 'audit' && (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <FileSearch className="h-5 w-5 text-primary shrink-0" />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                Security Audit Logs
              </h1>
              <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                <NumberFlow value={filteredLogs.length} />
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <SearchInput
                value={auditQuery}
                onChange={setAuditQuery}
                placeholder="Filter actions, targets..."
                className="w-48 sm:w-56"
              />
              <Select
                value={auditCategory}
                onValueChange={setAuditCategory}
                options={AUDIT_CATEGORY_OPTIONS}
                aria-label="Filter audit log category"
                className="w-36"
              />
            </div>
          </>
        )}
      </header>

      <div className="flex-1 overflow-y-auto p-6 pb-24">
        <div className="max-w-5xl mx-auto space-y-5">
          {/* TEAMS & SPACES */}
          {adminTab === 'teams' && (
            <div className="space-y-5">
              <p className="text-xs text-muted-foreground">
                3-Pillar Architecture: <strong className="font-medium text-foreground">Organization</strong> ({organization.name}) → <strong className="font-medium text-foreground">Teams</strong> (People &amp; RBAC) + <strong className="font-medium text-foreground">Spaces</strong> (Workspace Docs &amp; Bases) → <strong className="font-medium text-foreground">Projects</strong> (Tasks)
              </p>

              {/* 4-Card KPI Strip */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
                {[
                  {
                    label: 'Teams',
                    value: teams.length,
                    sub: 'People & RBAC groups',
                    Icon: Users,
                  },
                  {
                    label: 'Spaces',
                    value: spaces.length,
                    sub: `${spaces.filter((s) => s.visibility === 'company').length} company · ${spaces.filter((s) => s.visibility === 'team').length} team · ${spaces.filter((s) => s.visibility === 'private').length} private`,
                    Icon: Layers,
                  },
                  {
                    label: 'Members',
                    value: users.length,
                    sub: `Active ${organization.name} seats`,
                    Icon: CheckCircle2,
                  },
                  {
                    label: 'Projects',
                    value: projects.length,
                    sub: `${teamOwnedProjectsCount} team-owned · cross-functional`,
                    Icon: FolderKanban,
                  },
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    className="rounded-lg border border-border bg-card p-4 shadow-2xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span className="font-medium">{kpi.label}</span>
                      <kpi.Icon className="h-3.5 w-3.5 opacity-75" />
                    </div>
                    <p className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                      <NumberFlow value={kpi.value} />
                    </p>
                    <p className="text-[11px] text-muted-foreground tabular-nums truncate">
                      {kpi.sub}
                    </p>
                  </div>
                ))}
              </div>

              {/* Workspace Governance Policy Card */}
              <div className="rounded-lg border border-border bg-card p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="h-9 w-9 rounded-lg border border-primary/20 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                    <ShieldCheck className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-sm font-semibold text-foreground">
                        Workspace Governance Policy
                      </h2>
                      <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                        RBAC/ABAC Enforced
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Control who can create new Spaces. AI Copilot &amp; ⌘K Search strictly filter RAG context per signed-in user.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  <div className="w-64">
                    <Select
                      size="sm"
                      value={spaceCreationPolicy}
                      onValueChange={setSpaceCreationPolicy}
                      options={SPACE_CREATION_POLICY_OPTIONS}
                      aria-label="Space creation policy"
                      className="w-full"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setAdminTab('ai_gov')}
                  >
                    <Cpu className="h-3.5 w-3.5" />
                    <span>AI Governance</span>
                    <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
                  </Button>
                </div>
              </div>

              {/* Teams Table */}
              <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Teams Directory</h2>
                    <p className="text-xs text-muted-foreground">
                      Groups for @mentions, Approvals routing, Space access, and Project ownership
                    </p>
                  </div>
                  <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                    {teams.length} teams
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm min-w-[700px]">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                        <th className="py-2.5 px-4">Team</th>
                        <th className="py-2.5 px-3">Lead</th>
                        <th className="py-2.5 px-3">Members</th>
                        <th className="py-2.5 px-3">Linked Space</th>
                        <th className="py-2.5 px-4 text-right">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {teams.map((team) => {
                        const lead = getUserById(team.leadId);
                        const linkedSpace =
                          (team.defaultSpaceId
                            ? spaces.find((s) => s.id === team.defaultSpaceId)
                            : undefined) ?? spaces.find((s) => s.teamId === team.id);
                        const visibleMembers = team.memberIds.slice(0, 4).map((id) => getUserById(id));
                        const overflowCount = Math.max(0, team.memberIds.length - visibleMembers.length);

                        return (
                          <tr key={team.id} className="hover:bg-muted/30 transition-colors duration-150">
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-foreground">{team.name}</span>
                                <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-mono text-muted-foreground">
                                  @{team.handle}
                                </span>
                              </div>
                              <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
                                {team.description}
                              </p>
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <UserAvatar user={lead} size="xs" />
                                <span className="text-sm text-foreground">{lead.name}</span>
                              </div>
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <div className="flex -space-x-1.5">
                                  {visibleMembers.map((member) => (
                                    <UserAvatar
                                      key={member.id}
                                      user={member}
                                      size="xs"
                                      className="ring-2 ring-card"
                                    />
                                  ))}
                                </div>
                                <span className="text-xs font-mono text-muted-foreground tabular-nums">
                                  {overflowCount > 0 ? `+${overflowCount} · ` : ''}
                                  {team.memberIds.length}
                                </span>
                              </div>
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              {linkedSpace ? (
                                <Tooltip content="Open linked Space in Workspace">
                                  <button
                                    type="button"
                                    onClick={() => jumpToSpace(linkedSpace.id)}
                                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 hover:bg-accent hover:border-primary/40 px-2.5 py-1 text-xs font-medium text-foreground transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                                  >
                                    <Layers className="h-3 w-3 text-primary shrink-0" />
                                    <span className="truncate max-w-[160px]">{linkedSpace.name}</span>
                                    <ArrowUpRight className="h-3 w-3 text-muted-foreground shrink-0" />
                                  </button>
                                </Tooltip>
                              ) : (
                                <span className="text-xs text-muted-foreground">No linked Space</span>
                              )}
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setManagingTeamId(team.id)}
                              >
                                <Settings className="h-3.5 w-3.5" />
                                Manage
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Spaces Overview Table */}
              <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Workspace Spaces</h2>
                    <p className="text-xs text-muted-foreground">
                      Flat content containers holding Docs, Bases, Sheets, Slides, and Forms
                    </p>
                  </div>
                  <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
                    {spaces.length} {spaces.length === 1 ? 'space' : 'spaces'}
                  </span>
                </div>
                <div className="divide-y divide-border">
                  {spaces.map((space) => {
                    const ownerTeam = space.teamId
                      ? teams.find((t) => t.id === space.teamId)
                      : undefined;
                    const assetCount = assets.filter((a) => a.spaceId === space.id).length;
                    const VisIcon =
                      space.visibility === 'company'
                        ? Globe
                        : space.visibility === 'private'
                          ? Lock
                          : Users;

                    return (
                      <div
                        key={space.id}
                        className="px-4 py-3 flex items-center justify-between gap-4 hover:bg-muted/25 transition-colors duration-150"
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          <div className="h-8 w-8 rounded-md border border-border bg-muted/50 text-foreground flex items-center justify-center shrink-0 mt-0.5">
                            <SpaceIcon icon={space.icon} className="h-4 w-4 text-muted-foreground" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-foreground truncate">
                                {space.name}
                              </span>
                              <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                                <VisIcon className="h-2.5 w-2.5 shrink-0" />
                                {space.visibility === 'company'
                                  ? 'Company'
                                  : space.visibility === 'private'
                                    ? 'Private'
                                    : ownerTeam
                                      ? `Team · @${ownerTeam.handle}`
                                      : 'Team'}
                              </span>
                              {space.defaultAccess === 'view' && (
                                <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                  View-only default
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5 truncate">
                              {space.description}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-mono text-muted-foreground tabular-nums mr-1">
                            {assetCount} {assetCount === 1 ? 'file' : 'files'}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setManagingSpaceId(space.id)}
                          >
                            <Settings className="h-3.5 w-3.5" />
                            Manage
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => jumpToSpace(space.id)}
                          >
                            Open
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <CalendarSettingsCard
                organizationName={organization.name}
                settings={organization.calendarSettings}
                canEdit={isOrgAdmin(currentUser)}
                onUpdate={updateOrganizationCalendarSettings}
              />
            </div>
          )}

          {/* SECURITY & DLP */}
          {adminTab === 'dlp' && (
            <>
              <p className="text-xs text-muted-foreground">
                Encrypted in transit &amp; at rest · Workspace access controls · Non-removable UI watermark
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Interactive Dynamic Watermark Preview Card */}
                <div
                  className={`rounded-lg border bg-card p-5 shadow-2xs space-y-3 transition-colors duration-150 ${
                    watermarkEnabled ? 'border-primary/50' : 'border-border'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="h-9 w-9 rounded-md border border-primary/20 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <Eye className="h-4 w-4" />
                      </div>
                      <div>
                        <h2 className="text-sm font-semibold text-foreground">
                          Dynamic User Watermark Overlay
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          Live preview across Docs, Sheets, Slides &amp; Meetings
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-mono font-medium text-muted-foreground">
                        {watermarkEnabled ? 'Active' : 'Off'}
                      </span>
                      <Switch
                        checked={watermarkEnabled}
                        onCheckedChange={setWatermarkEnabled}
                        aria-label="Toggle Dynamic User Watermark Overlay"
                      />
                    </div>
                  </div>
                  <p className="text-sm text-muted-foreground leading-relaxed">
                    Toggle this switch to render a real-time, non-removable diagonal identity watermark (
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {currentUser.name} · {currentUser.email}
                    </code>
                    ) across the entire application viewport.
                  </p>
                </div>

                {/* Additional DLP Policies */}
                <div className="rounded-lg border border-border bg-card p-5 shadow-2xs space-y-4">
                  <h2 className="text-sm font-semibold text-foreground">Sensitive Asset Controls</h2>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-foreground">Block External Guest Downloads</p>
                      <p className="text-xs text-muted-foreground">
                        Enforce viewer-only links on Finance and Legal drives
                      </p>
                    </div>
                    <Switch
                      checked={dlpBlockDownload}
                      onCheckedChange={setDlpBlockDownload}
                      aria-label="Block External Guest Downloads"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 pt-3.5 border-t border-border">
                    <div>
                      <p className="text-sm font-medium text-foreground">Restrict Clipboard Copy/Print</p>
                      <p className="text-xs text-muted-foreground">
                        Applied to Confidential &amp; AI-Excluded documents
                      </p>
                    </div>
                    <Switch
                      checked={dlpBlockCopy}
                      onCheckedChange={setDlpBlockCopy}
                      aria-label="Restrict Clipboard Copy or Print"
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {/* SSO & SCIM */}
          {adminTab === 'sso' && (
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                Single Sign-On, automated team directory sync, and multi-factor authentication policies
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {[
                  { name: 'Okta Enterprise (SAML 2.0)', status: 'Connected', detail: '36 active identities · MFA enforced' },
                  { name: 'SCIM 2.0 Org Chart Sync', status: 'Healthy', detail: 'Last sync 4 mins ago · 7 departments' },
                  { name: 'Passkey / WebAuthn + TOTP', status: 'Required', detail: 'Zero password-only admin logins' },
                ].map((card) => (
                  <div
                    key={card.name}
                    className="rounded-lg border border-border bg-card p-4 space-y-2 shadow-2xs"
                  >
                    <div className="flex items-center justify-between">
                      <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                      <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        {card.status}
                      </span>
                    </div>
                    <p className="text-sm font-semibold text-foreground">{card.name}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">{card.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* AI GOVERNANCE */}
          {adminTab === 'ai_gov' && (
            <div className="space-y-5">
              <p className="text-xs text-muted-foreground">
                Zero training on customer data · Per-workspace provider switching · Confidential folder exclusions
              </p>

              {/* LLM Provider Switcher */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {(
                  [
                    {
                      id: 'managed_cloud',
                      title: 'Achilles Managed Cloud',
                      desc: 'Turnkey zero-retention enterprise AI routing with automatic failover.',
                      badge: 'Default',
                    },
                    {
                      id: 'byok',
                      title: 'BYOK (Bring Your Own Key)',
                      desc: 'Use your own OpenAI, Anthropic, or Gemini enterprise API keys.',
                      badge: 'Enterprise',
                    },
                    {
                      id: 'private_llm',
                      title: 'Private AI (Ollama / vLLM)',
                      desc: '100% private VPC / on-premise OpenAI-compatible inference.',
                      badge: 'Self-Host',
                    },
                  ] as { id: AiProviderMode; title: string; desc: string; badge: string }[]
                ).map((opt) => {
                  const active = aiProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAiProvider(opt.id)}
                      className={`text-left rounded-lg border p-4 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                        active
                          ? 'border-primary/45 bg-primary/[0.06]'
                          : 'border-border bg-card hover:border-primary/30'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <Sparkles
                          className={`h-4 w-4 ${
                            active ? 'text-primary' : 'text-muted-foreground'
                          }`}
                        />
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-mono font-medium ${
                            active
                              ? 'border-primary/30 bg-primary/10 text-primary'
                              : 'border-border bg-muted/50 text-muted-foreground'
                          }`}
                        >
                          {opt.badge}
                        </span>
                      </div>
                      <p className="text-sm font-semibold text-foreground">{opt.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>

              {/* AI-Excluded Folder Controls */}
              <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4 text-amber-500" />
                    <h2 className="text-sm font-semibold text-foreground">
                      AI-Excluded / Confidential Folders
                    </h2>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                    <NumberFlow value={excludedCount} />
                    <span>excluded</span>
                  </span>
                </div>
                <div className="divide-y divide-border">
                  {aiExcludedFolders.map((folder) => (
                    <div key={folder.id} className="px-4 py-3.5 flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-medium text-foreground">{folder.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                          {folder.department} · {folder.itemCount} documents
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                            folder.excluded
                              ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          {folder.excluded ? 'AI-Excluded (Blocked)' : 'Indexed (ACL-Filtered)'}
                        </span>
                        <Switch
                          checked={folder.excluded}
                          onCheckedChange={() => toggleAiExcludedFolder(folder.id)}
                          aria-label={`Exclude ${folder.name} from AI indexing`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Agents Governance */}
              {(() => {
                const governedAgents = agents.filter(
                  (a) =>
                    a.visibility !== 'personal' &&
                    (a.status === 'published' || a.status === 'paused')
                );
                return (
                  <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
                    <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <Bot className="h-4 w-4 text-primary shrink-0" />
                        <div className="min-w-0">
                          <h2 className="text-sm font-semibold text-foreground">
                            Agents Governance
                          </h2>
                          <p className="text-xs text-muted-foreground">
                            Shared Organization, Team, and Project agents (Personal agents remain strictly private)
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => openAgentsDirectory('audit')}
                        className="shrink-0"
                      >
                        <span>Agent Audit Log</span>
                        <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                    </div>
                    <div className="divide-y divide-border">
                      {governedAgents.map((ag) => {
                        const isPublished = ag.status === 'published';
                        const owner = getUserById(ag.ownerId);
                        return (
                          <div
                            key={ag.id}
                            className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-muted/25 transition-colors duration-150"
                          >
                            <div className="flex items-start gap-3 min-w-0">
                              <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="sm" />
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <button
                                    type="button"
                                    onClick={() => openAgent(ag.id, 'studio')}
                                    className="text-sm font-semibold text-foreground hover:text-primary transition-colors cursor-pointer truncate"
                                  >
                                    {ag.name}
                                  </button>
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono text-muted-foreground">
                                    @{ag.handle}
                                  </span>
                                  <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium capitalize text-muted-foreground">
                                    {ag.visibility}
                                  </span>
                                  <span
                                    className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                                      ag.autonomyMode === 'hitl-confirm'
                                        ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                        : 'border-border bg-muted/40 text-muted-foreground'
                                    }`}
                                  >
                                    {ag.autonomyMode === 'hitl-confirm'
                                      ? 'HITL Confirm'
                                      : 'Read-Only'}
                                  </span>
                                </div>
                                <p className="text-xs text-muted-foreground mt-0.5 truncate">
                                  Owner: {owner.name} ·{' '}
                                  <span className="font-mono tabular-nums">
                                    {ag.usageCount} runs
                                  </span>
                                  {ag.allowExternalGuests ? ' · External Guests Allowed' : ''}
                                </p>
                              </div>
                            </div>

                            <div className="flex items-center gap-3 shrink-0 self-end sm:self-center">
                              <span
                                className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                                  isPublished
                                    ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                    : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                }`}
                              >
                                {isPublished ? 'Published' : 'Paused'}
                              </span>
                              <Switch
                                checked={isPublished}
                                onCheckedChange={() => toggleAgentStatus(ag.id)}
                                aria-label={`Toggle published status for ${ag.name}`}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* AUDIT LOGS */}
          {adminTab === 'audit' && (
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                Includes Copilot queries, permission checks, and DLP enforcement events
              </p>

              <div className="rounded-lg border border-border bg-card overflow-x-auto shadow-2xs">
                <table className="w-full text-left text-sm min-w-[740px]">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                      <th className="py-3 px-4">Time</th>
                      <th className="py-3 px-3">Category</th>
                      <th className="py-3 px-3">Actor</th>
                      <th className="py-3 px-3">Action &amp; Detail</th>
                      <th className="py-3 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-muted/30 transition-colors duration-150">
                        <td className="py-3 px-4 font-mono text-xs tabular-nums text-muted-foreground whitespace-nowrap">
                          {log.timestamp}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`rounded-md border px-2 py-0.5 text-xs font-mono font-medium ${
                              log.category === 'AI_RAG'
                                ? 'border-primary/25 bg-primary/10 text-primary'
                                : log.category === 'DLP'
                                  ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                  : 'border-border bg-muted/60 text-muted-foreground'
                            }`}
                          >
                            {log.category}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-sm font-medium text-foreground whitespace-nowrap">
                          {getUserById(log.actorId).name}
                        </td>
                        <td className="py-3 px-3">
                          <p className="font-mono text-xs font-semibold text-foreground">
                            {log.action} ·{' '}
                            <span className="font-sans font-normal text-sm text-muted-foreground">{log.target}</span>
                          </p>
                          <p className="text-xs text-muted-foreground mt-0.5">{log.detail}</p>
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                              log.status === 'BLOCKED'
                                ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                                : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {log.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Create Team Dialog */}
      <Dialog open={createTeamOpen} onOpenChange={setCreateTeamOpen}>
        <DialogContent className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col" showCloseButton={false}>
          <form onSubmit={handleCreateTeamSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                  <Users className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <DialogTitle>New Team</DialogTitle>
                  <DialogDescription className="mt-0.5">
                    Add a people &amp; permissions group for Approvals, Projects, and Spaces.
                  </DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
              <div className="space-y-1.5">
                <label htmlFor="create-team-name" className="text-xs font-medium text-foreground block">
                  Team Name
                </label>
                <input
                  id="create-team-name"
                  type="text"
                  autoFocus
                  required
                  value={teamName}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setTeamName(nextName);
                    if (!handleEdited) {
                      setTeamHandle(slugifyHandle(nextName));
                    }
                  }}
                  placeholder="e.g., Growth Marketing, Platform Security"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="create-team-handle" className="text-xs font-medium text-foreground block">
                  Team Handle
                </label>
                <div className="flex items-center rounded-md border border-input bg-background px-3 h-9 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
                  <span className="text-xs font-mono text-muted-foreground mr-1">@</span>
                  <input
                    id="create-team-handle"
                    type="text"
                    value={teamHandle}
                    onChange={(e) => {
                      setHandleEdited(true);
                      setTeamHandle(slugifyHandle(e.target.value));
                    }}
                    placeholder="growth"
                    className="w-full bg-transparent text-sm font-mono text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="create-team-desc" className="text-xs font-medium text-foreground block">
                  Description
                </label>
                <input
                  id="create-team-desc"
                  type="text"
                  value={teamDescription}
                  onChange={(e) => setTeamDescription(e.target.value)}
                  placeholder="Scope of ownership and responsibilities"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Team Lead</span>
                <Select
                  value={teamLeadId}
                  onValueChange={setTeamLeadId}
                  options={userSelectOptions}
                  aria-label="Team Lead"
                  className="w-full"
                />
              </div>

              <div className="rounded-lg border border-border bg-muted/35 p-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground truncate">
                    Auto-create &ldquo;{teamName.trim() || 'Team'}&rdquo; Space in Workspace
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Creates a Team-visible Space linked to this group for Docs, Bases, and Sheets.
                  </p>
                </div>
                <Switch
                  checked={autoCreateSpace}
                  onCheckedChange={setAutoCreateSpace}
                  aria-label="Auto-create linked Space in Workspace"
                />
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setCreateTeamOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="default" size="sm" disabled={!teamName.trim()}>
                Create Team
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <CreateSpaceDialog
        open={createSpaceOpen}
        onOpenChange={setCreateSpaceOpen}
      />

      <ManageTeamDialog
        team={managingTeam}
        open={Boolean(managingTeam)}
        onOpenChange={(open) => {
          if (!open) setManagingTeamId(null);
        }}
      />

      <SpaceSettingsDialog
        space={managingSpace}
        open={Boolean(managingSpace)}
        onOpenChange={(open) => {
          if (!open) setManagingSpaceId(null);
        }}
      />
    </div>
  );
};
