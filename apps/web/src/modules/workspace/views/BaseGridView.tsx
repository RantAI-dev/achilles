import React, { useEffect, useMemo, useRef, useState } from 'react';
import NumberFlow from '@number-flow/react';
import { Popover } from '@base-ui/react/popover';
import {
  AlertCircle,
  AlignJustify,
  ArrowUpDown,
  Bookmark,
  Building2,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  DollarSign,
  Filter,
  Flag,
  Hash,
  Layers,
  Link2,
  ListFilter,
  PanelRightOpen,
  Plus,
  Search,
  Sigma,
  Sparkles,
  Trash2,
  Type,
  User,
  X,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import { DatePicker } from '../../../components/ui/date-picker';
import type {
  BaseAccount,
  BaseCustomFieldDef,
  BaseMilestone,
  BaseRecord,
  BaseStage,
  WorkspaceAsset,
} from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Switch } from '../../../components/ui/switch';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';

export type BaseTableKey = 'initiatives' | 'accounts' | 'milestones';
type RowHeightMode = 'compact' | 'medium' | 'tall';
type AggregationMode = 'sum' | 'average' | 'max' | 'min' | 'filled';

interface SavedGridView {
  id: string;
  name: string;
  table: BaseTableKey;
  groupBy: string;
  sortBy: string;
  stageFilter: 'all' | BaseStage;
  priorityFilter: 'all' | BaseRecord['priority'];
  departmentFilter: 'all' | string;
  segmentFilter: 'all' | BaseAccount['segment'];
  healthFilter: 'all' | BaseAccount['health'];
  msStatusFilter: 'all' | BaseMilestone['status'];
  hiddenFields: string[];
  rowHeight: RowHeightMode;
  custom?: boolean;
}

export interface BaseGridViewProps {
  asset: WorkspaceAsset;
  activeTable: BaseTableKey;
  rows: BaseRecord[];
  accounts: BaseAccount[];
  milestones: BaseMilestone[];
  canEdit?: boolean;
  onOpenRecordDrawer: (recordId: string) => void;
}

const STAGES: BaseStage[] = ['Backlog', 'In Progress', 'Review', 'Done'];
const STAGE_OPTIONS: SelectOption<BaseStage>[] = STAGES.map((st) => ({ value: st, label: st }));

const PRIORITY_OPTIONS: SelectOption<BaseRecord['priority']>[] = [
  { value: 'P0', label: 'P0 - Critical' },
  { value: 'P1', label: 'P1 - High' },
  { value: 'P2', label: 'P2 - Normal' },
];

const SEGMENT_OPTIONS: SelectOption<BaseAccount['segment']>[] = [
  { value: 'Enterprise', label: 'Enterprise' },
  { value: 'Mid-Market', label: 'Mid-Market' },
  { value: 'Startup', label: 'Startup' },
];

const HEALTH_OPTIONS: SelectOption<BaseAccount['health']>[] = [
  { value: 'Healthy', label: 'Healthy' },
  { value: 'Expanding', label: 'Expanding' },
  { value: 'At Risk', label: 'At Risk' },
];

const MILESTONE_STATUS_OPTIONS: SelectOption<BaseMilestone['status']>[] = [
  { value: 'Planned', label: 'Planned' },
  { value: 'In Progress', label: 'In Progress' },
  { value: 'Completed', label: 'Completed' },
];

const FIELD_TYPE_OPTIONS: SelectOption<BaseCustomFieldDef['type']>[] = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'select', label: 'Select' },
];

const AGGREGATION_OPTIONS: SelectOption<AggregationMode>[] = [
  { value: 'sum', label: 'Sum' },
  { value: 'average', label: 'Average' },
  { value: 'max', label: 'Max' },
  { value: 'min', label: 'Min' },
  { value: 'filled', label: 'Filled' },
];

const PRESET_VIEWS: Record<BaseTableKey, SavedGridView[]> = {
  initiatives: [
    {
      id: 'preset-all-records',
      name: 'All Records',
      table: 'initiatives',
      groupBy: 'none',
      sortBy: 'none',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
    {
      id: 'preset-by-stage',
      name: 'By Stage',
      table: 'initiatives',
      groupBy: 'stage',
      sortBy: 'none',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
    {
      id: 'preset-p0-critical',
      name: 'P0 Critical',
      table: 'initiatives',
      groupBy: 'none',
      sortBy: 'none',
      stageFilter: 'all',
      priorityFilter: 'P0',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
    {
      id: 'preset-executive',
      name: 'Executive View',
      table: 'initiatives',
      groupBy: 'none',
      sortBy: 'budget_desc',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: ['department', 'targetDate', 'aiSummary'],
      rowHeight: 'medium',
    },
  ],
  accounts: [
    {
      id: 'preset-all-accounts',
      name: 'All Accounts',
      table: 'accounts',
      groupBy: 'none',
      sortBy: 'none',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
    {
      id: 'preset-accounts-health',
      name: 'By Health',
      table: 'accounts',
      groupBy: 'health',
      sortBy: 'arr_desc',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
  ],
  milestones: [
    {
      id: 'preset-all-milestones',
      name: 'All Milestones',
      table: 'milestones',
      groupBy: 'none',
      sortBy: 'none',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
    {
      id: 'preset-milestones-status',
      name: 'By Status',
      table: 'milestones',
      groupBy: 'status',
      sortBy: 'due_date',
      stageFilter: 'all',
      priorityFilter: 'all',
      departmentFilter: 'all',
      segmentFilter: 'all',
      healthFilter: 'all',
      msStatusFilter: 'all',
      hiddenFields: [],
      rowHeight: 'medium',
    },
  ],
};

const ROW_HEIGHT_CLASS: Record<RowHeightMode, string> = {
  compact: 'h-9',
  medium: 'h-11',
  tall: 'h-14',
};

const ROW_HEIGHT_LABEL: Record<RowHeightMode, string> = {
  compact: 'Compact',
  medium: 'Medium',
  tall: 'Tall',
};

const PRIORITY_ORDER: Record<BaseRecord['priority'], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

function stagePillClass(stage: BaseStage): string {
  switch (stage) {
    case 'Done':
      return 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    case 'Review':
      return 'border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300';
    case 'In Progress':
      return 'border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300';
    default:
      return 'border-border bg-muted/70 text-muted-foreground';
  }
}

function priorityPillClass(priority: BaseRecord['priority']): string {
  switch (priority) {
    case 'P0':
      return 'border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300';
    case 'P1':
      return 'border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300';
    default:
      return 'border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300';
  }
}

function healthPillClass(health: BaseAccount['health']): string {
  switch (health) {
    case 'Healthy':
      return 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    case 'Expanding':
      return 'border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300';
    case 'At Risk':
      return 'border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300';
  }
}

function milestoneStatusPillClass(status: BaseMilestone['status']): string {
  switch (status) {
    case 'Completed':
      return 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    case 'In Progress':
      return 'border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300';
    default:
      return 'border-border bg-muted/70 text-muted-foreground';
  }
}

function priorityLabel(p: BaseRecord['priority']): string {
  if (p === 'P0') return 'P0 - Critical';
  if (p === 'P1') return 'P1 - High';
  return 'P2 - Normal';
}

const POPOVER_SURFACE_CLASS =
  'rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-3.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]';

interface SpreadsheetInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string | number;
  onValueChange: (nextValue: string) => void;
}

const SpreadsheetInput: React.FC<SpreadsheetInputProps> = ({
  value,
  onValueChange,
  onFocus,
  onKeyDown,
  ...rest
}) => {
  const initialValueRef = useRef<string>(String(value));

  return (
    <input
      {...rest}
      value={value}
      onFocus={(e) => {
        initialValueRef.current = String(value);
        onFocus?.(e);
      }}
      onChange={(e) => {
        if (rest.readOnly) return;
        onValueChange(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (!rest.readOnly) {
            onValueChange(initialValueRef.current);
          }
          e.currentTarget.blur();
        }
        onKeyDown?.(e);
      }}
    />
  );
};

export const BaseGridView: React.FC<BaseGridViewProps> = ({
  asset,
  activeTable,
  rows,
  accounts,
  milestones,
  canEdit = true,
  onOpenRecordDrawer,
}) => {
  const {
    organization,
    users,
    getUserById,
    updateBaseRecord,
    updateBaseRecordStage,
    addBaseRecord,
    deleteBaseRecords,
    addBaseAccount,
    updateBaseAccount,
    addBaseMilestone,
    updateBaseMilestone,
    baseCustomFields,
    addBaseCustomField,
    updateBaseRecordCustomField,
  } = useAchilles();

  const holidayByDate = useMemo(
    () => new Map(organization.calendarSettings.holidays.map((h) => [h.date, h] as const)),
    [organization.calendarSettings.holidays]
  );

  // View controls
  const [searchQuery, setSearchQuery] = useState('');
  const [searchExpanded, setSearchExpanded] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [rowHeight, setRowHeight] = useState<RowHeightMode>('medium');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [hiddenFields, setHiddenFields] = useState<string[]>([]);
  const [aggregationMode, setAggregationMode] = useState<AggregationMode>('sum');

  // Saved Views (per asset.id)
  const [customViewsByAsset, setCustomViewsByAsset] = useState<Record<string, SavedGridView[]>>({});
  const [activeViewByKey, setActiveViewByKey] = useState<Record<string, string>>({});
  const [savedViewsOpen, setSavedViewsOpen] = useState(false);
  const [savingNewView, setSavingNewView] = useState(false);
  const [newViewName, setNewViewName] = useState('');

  // Filter controls
  const [stageFilter, setStageFilter] = useState<'all' | BaseStage>('all');
  const [priorityFilter, setPriorityFilter] = useState<'all' | BaseRecord['priority']>('all');
  const [departmentFilter, setDepartmentFilter] = useState<'all' | string>('all');
  const [segmentFilter, setSegmentFilter] = useState<'all' | BaseAccount['segment']>('all');
  const [healthFilter, setHealthFilter] = useState<'all' | BaseAccount['health']>('all');
  const [msStatusFilter, setMsStatusFilter] = useState<'all' | BaseMilestone['status']>('all');

  // Group By & Sort
  const [groupBy, setGroupBy] = useState<string>('none');
  const [sortBy, setSortBy] = useState<string>('none');

  // Add Field Popover
  const [addFieldOpen, setAddFieldOpen] = useState(false);
  const [newFieldName, setNewFieldName] = useState('');
  const [newFieldType, setNewFieldType] = useState<BaseCustomFieldDef['type']>('text');
  const [newFieldOptionsText, setNewFieldOptionsText] = useState('');

  // Bottom inline "+ Add record" draft
  const [inlineDraft, setInlineDraft] = useState('');
  const inlineAddInputRef = useRef<HTMLInputElement | null>(null);

  const viewsForTable = useMemo(() => {
    const customForTable = (customViewsByAsset[asset.id] ?? []).filter(
      (v) => v.table === activeTable
    );
    return [...PRESET_VIEWS[activeTable], ...customForTable];
  }, [customViewsByAsset, asset.id, activeTable]);

  const activeViewKey = `${asset.id}:${activeTable}`;
  const activeViewId = activeViewByKey[activeViewKey] ?? PRESET_VIEWS[activeTable][0].id;
  const activeSavedView = useMemo(
    () => viewsForTable.find((v) => v.id === activeViewId) ?? viewsForTable[0],
    [viewsForTable, activeViewId]
  );

  const isViewModified = useMemo(() => {
    if (!activeSavedView) return false;
    const curHidden = [...hiddenFields].sort().join(',');
    const viewHidden = [...activeSavedView.hiddenFields].sort().join(',');
    return (
      groupBy !== activeSavedView.groupBy ||
      sortBy !== activeSavedView.sortBy ||
      stageFilter !== activeSavedView.stageFilter ||
      priorityFilter !== activeSavedView.priorityFilter ||
      departmentFilter !== activeSavedView.departmentFilter ||
      segmentFilter !== activeSavedView.segmentFilter ||
      healthFilter !== activeSavedView.healthFilter ||
      msStatusFilter !== activeSavedView.msStatusFilter ||
      rowHeight !== activeSavedView.rowHeight ||
      curHidden !== viewHidden
    );
  }, [
    activeSavedView,
    groupBy,
    sortBy,
    stageFilter,
    priorityFilter,
    departmentFilter,
    segmentFilter,
    healthFilter,
    msStatusFilter,
    rowHeight,
    hiddenFields,
  ]);

  const applySavedViewState = (view: SavedGridView) => {
    setCollapsedGroups({});
    setStageFilter(view.stageFilter);
    setPriorityFilter(view.priorityFilter);
    setDepartmentFilter(view.departmentFilter);
    setSegmentFilter(view.segmentFilter);
    setHealthFilter(view.healthFilter);
    setMsStatusFilter(view.msStatusFilter);
    setGroupBy(view.groupBy);
    setSortBy(view.sortBy);
    setHiddenFields(view.hiddenFields);
    setRowHeight(view.rowHeight);
  };

  const handleSelectSavedView = (view: SavedGridView) => {
    setActiveViewByKey((prev) => ({ ...prev, [activeViewKey]: view.id }));
    applySavedViewState(view);
    setSavingNewView(false);
    setSavedViewsOpen(false);
  };

  const handleSaveNewView = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newViewName.trim();
    if (!trimmed) return;
    const created: SavedGridView = {
      id: `view-custom-${Date.now()}`,
      name: trimmed,
      table: activeTable,
      groupBy,
      sortBy,
      stageFilter,
      priorityFilter,
      departmentFilter,
      segmentFilter,
      healthFilter,
      msStatusFilter,
      hiddenFields: [...hiddenFields],
      rowHeight,
      custom: true,
    };
    setCustomViewsByAsset((prev) => ({
      ...prev,
      [asset.id]: [...(prev[asset.id] ?? []), created],
    }));
    setActiveViewByKey((prev) => ({ ...prev, [activeViewKey]: created.id }));
    setNewViewName('');
    setSavingNewView(false);
    setSavedViewsOpen(false);
  };

  const viewsRef = useRef({ activeViewByKey, customViewsByAsset, applySavedViewState });
  useEffect(() => { viewsRef.current = { activeViewByKey, customViewsByAsset, applySavedViewState }; });
  useEffect(() => {
    setSelectedIds([]);
    setSearchQuery('');
    setSearchExpanded(false);
    setInlineDraft('');
    setSavingNewView(false);
    const targetId = viewsRef.current.activeViewByKey[`${asset.id}:${activeTable}`];
    const tableViews = viewsRef.current.customViewsByAsset[asset.id]?.filter((v) => v.table === activeTable) ?? [];
    const matched = [...PRESET_VIEWS[activeTable], ...tableViews].find((v) => v.id === targetId) ?? PRESET_VIEWS[activeTable][0];
    viewsRef.current.applySavedViewState(matched);
  }, [activeTable, asset.id]);

  // Clean up selectedIds if rows are deleted externally
  useEffect(() => {
    const validIds = new Set(rows.map((r) => r.id));
    setSelectedIds((prev) => prev.filter((id) => validIds.has(id)));
  }, [rows]);

  const customFields = useMemo(
    () => baseCustomFields.filter((f) => f.baseAssetId === asset.id),
    [baseCustomFields, asset.id]
  );

  const accountMap = useMemo(() => {
    const map = new Map<string, BaseAccount>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  const recordMap = useMemo(() => {
    const map = new Map<string, BaseRecord>();
    for (const rec of rows) map.set(rec.id, rec);
    return map;
  }, [rows]);

  const userSelectOptions = useMemo<SelectOption[]>(
    () => users.map((u) => ({ value: u.id, label: u.name })),
    [users]
  );

  const accountSelectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Unassigned' },
      ...accounts.map((a) => ({ value: a.id, label: a.name })),
    ],
    [accounts]
  );

  const initiativeSelectOptions = useMemo<SelectOption[]>(
    () => rows.map((r) => ({ value: r.id, label: r.title })),
    [rows]
  );

  const departmentFilterOptions = useMemo<SelectOption[]>(() => {
    const depts = Array.from(new Set(rows.map((r) => r.department).filter(Boolean))).sort();
    return [{ value: 'all', label: 'All Departments' }, ...depts.map((d) => ({ value: d, label: d }))];
  }, [rows]);

  const activeFilterCount = useMemo(() => {
    if (activeTable === 'initiatives') {
      return (
        (stageFilter !== 'all' ? 1 : 0) +
        (priorityFilter !== 'all' ? 1 : 0) +
        (departmentFilter !== 'all' ? 1 : 0)
      );
    }
    if (activeTable === 'accounts') {
      return (segmentFilter !== 'all' ? 1 : 0) + (healthFilter !== 'all' ? 1 : 0);
    }
    return msStatusFilter !== 'all' ? 1 : 0;
  }, [
    activeTable,
    stageFilter,
    priorityFilter,
    departmentFilter,
    segmentFilter,
    healthFilter,
    msStatusFilter,
  ]);

  const clearFilters = () => {
    setStageFilter('all');
    setPriorityFilter('all');
    setDepartmentFilter('all');
    setSegmentFilter('all');
    setHealthFilter('all');
    setMsStatusFilter('all');
  };

  // Filtered + Sorted rows for Initiatives
  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = rows.filter((rec) => {
      if (stageFilter !== 'all' && rec.stage !== stageFilter) return false;
      if (priorityFilter !== 'all' && rec.priority !== priorityFilter) return false;
      if (departmentFilter !== 'all' && rec.department !== departmentFilter) return false;
      if (q) {
        const ownerName = getUserById(rec.ownerId).name.toLowerCase();
        const accName = rec.accountId ? (accountMap.get(rec.accountId)?.name.toLowerCase() ?? '') : '';
        const matches =
          rec.title.toLowerCase().includes(q) ||
          rec.department.toLowerCase().includes(q) ||
          rec.stage.toLowerCase().includes(q) ||
          ownerName.includes(q) ||
          accName.includes(q) ||
          rec.aiFieldSummary.toLowerCase().includes(q);
        if (!matches) return false;
      }
      return true;
    });

    if (sortBy === 'none') return filtered;
    return [...filtered].sort((a, b) => {
      if (sortBy === 'title_asc') return a.title.localeCompare(b.title);
      if (sortBy === 'priority') return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
      if (sortBy === 'budget_desc') return (b.budget || 0) - (a.budget || 0);
      if (sortBy === 'target_date') return a.targetDate.localeCompare(b.targetDate);
      return 0;
    });
  }, [
    rows,
    stageFilter,
    priorityFilter,
    departmentFilter,
    searchQuery,
    sortBy,
    getUserById,
    accountMap,
  ]);

  // Filtered + Sorted rows for Accounts
  const visibleAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = accounts.filter((acc) => {
      if (segmentFilter !== 'all' && acc.segment !== segmentFilter) return false;
      if (healthFilter !== 'all' && acc.health !== healthFilter) return false;
      if (q) {
        const ownerName = getUserById(acc.ownerId).name.toLowerCase();
        const matches =
          acc.name.toLowerCase().includes(q) ||
          acc.region.toLowerCase().includes(q) ||
          acc.segment.toLowerCase().includes(q) ||
          acc.health.toLowerCase().includes(q) ||
          ownerName.includes(q);
        if (!matches) return false;
      }
      return true;
    });

    if (sortBy === 'none') return filtered;
    return [...filtered].sort((a, b) => {
      if (sortBy === 'name_asc') return a.name.localeCompare(b.name);
      if (sortBy === 'arr_desc') return (b.arr || 0) - (a.arr || 0);
      if (sortBy === 'health') return a.health.localeCompare(b.health);
      return 0;
    });
  }, [accounts, segmentFilter, healthFilter, searchQuery, sortBy, getUserById]);

  // Filtered + Sorted rows for Milestones
  const visibleMilestones = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = milestones.filter((ms) => {
      if (msStatusFilter !== 'all' && ms.status !== msStatusFilter) return false;
      if (q) {
        const ownerName = getUserById(ms.ownerId).name.toLowerCase();
        const parentTitle = recordMap.get(ms.recordId)?.title.toLowerCase() ?? '';
        const matches =
          ms.title.toLowerCase().includes(q) ||
          ms.status.toLowerCase().includes(q) ||
          ownerName.includes(q) ||
          parentTitle.includes(q);
        if (!matches) return false;
      }
      return true;
    });

    if (sortBy === 'none') return filtered;
    return [...filtered].sort((a, b) => {
      if (sortBy === 'title_asc') return a.title.localeCompare(b.title);
      if (sortBy === 'due_date') return a.dueDate.localeCompare(b.dueDate);
      if (sortBy === 'status') return a.status.localeCompare(b.status);
      return 0;
    });
  }, [milestones, msStatusFilter, searchQuery, sortBy, getUserById, recordMap]);

  // Grouping logic
  interface GroupBucket<T> {
    key: string;
    label: string;
    pillClass: string;
    items: T[];
  }

  const initiativeGroups = useMemo<GroupBucket<BaseRecord>[] | null>(() => {
    if (activeTable !== 'initiatives' || groupBy === 'none') return null;
    const map = new Map<string, GroupBucket<BaseRecord>>();

    const ensureBucket = (key: string, label: string, pillClass: string) => {
      if (!map.has(key)) {
        map.set(key, { key, label, pillClass, items: [] });
      }
      return map.get(key)!;
    };

    if (groupBy === 'stage') {
      for (const st of STAGES) ensureBucket(st, st, stagePillClass(st));
    } else if (groupBy === 'priority') {
      ensureBucket('P0', 'P0 - Critical', priorityPillClass('P0'));
      ensureBucket('P1', 'P1 - High', priorityPillClass('P1'));
      ensureBucket('P2', 'P2 - Normal', priorityPillClass('P2'));
    }

    for (const rec of visibleRows) {
      if (groupBy === 'stage') {
        ensureBucket(rec.stage, rec.stage, stagePillClass(rec.stage)).items.push(rec);
      } else if (groupBy === 'priority') {
        ensureBucket(rec.priority, priorityLabel(rec.priority), priorityPillClass(rec.priority)).items.push(rec);
      } else if (groupBy === 'department') {
        const dept = rec.department || 'Unassigned';
        ensureBucket(
          dept,
          dept,
          'border-border bg-muted/70 text-foreground'
        ).items.push(rec);
      } else if (groupBy === 'account') {
        const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
        const key = acc ? acc.id : '__none__';
        const label = acc ? acc.name : 'Unassigned';
        ensureBucket(
          key,
          label,
          acc
            ? 'border-primary/25 bg-primary/10 text-primary'
            : 'border-border bg-muted/70 text-muted-foreground'
        ).items.push(rec);
      }
    }

    return Array.from(map.values()).filter((g) => g.items.length > 0);
  }, [activeTable, groupBy, visibleRows, accountMap]);

  const accountGroups = useMemo<GroupBucket<BaseAccount>[] | null>(() => {
    if (activeTable !== 'accounts' || groupBy === 'none') return null;
    const map = new Map<string, GroupBucket<BaseAccount>>();
    const ensureBucket = (key: string, label: string, pillClass: string) => {
      if (!map.has(key)) map.set(key, { key, label, pillClass, items: [] });
      return map.get(key)!;
    };

    for (const acc of visibleAccounts) {
      if (groupBy === 'health') {
        ensureBucket(acc.health, acc.health, healthPillClass(acc.health)).items.push(acc);
      } else if (groupBy === 'segment') {
        ensureBucket(
          acc.segment,
          acc.segment,
          'border-border bg-muted/70 text-foreground'
        ).items.push(acc);
      }
    }
    return Array.from(map.values());
  }, [activeTable, groupBy, visibleAccounts]);

  const milestoneGroups = useMemo<GroupBucket<BaseMilestone>[] | null>(() => {
    if (activeTable !== 'milestones' || groupBy === 'none') return null;
    const map = new Map<string, GroupBucket<BaseMilestone>>();
    const ensureBucket = (key: string, label: string, pillClass: string) => {
      if (!map.has(key)) map.set(key, { key, label, pillClass, items: [] });
      return map.get(key)!;
    };

    for (const ms of visibleMilestones) {
      if (groupBy === 'status') {
        ensureBucket(ms.status, ms.status, milestoneStatusPillClass(ms.status)).items.push(ms);
      } else if (groupBy === 'initiative') {
        const parent = recordMap.get(ms.recordId);
        const key = parent ? parent.id : '__unlinked__';
        const label = parent ? parent.title : 'Unlinked';
        ensureBucket(
          key,
          label,
          'border-primary/25 bg-primary/10 text-primary'
        ).items.push(ms);
      }
    }
    return Array.from(map.values());
  }, [activeTable, groupBy, visibleMilestones, recordMap]);

  const cycleRowHeight = () => {
    setRowHeight((prev) => (prev === 'compact' ? 'medium' : prev === 'medium' ? 'tall' : 'compact'));
  };

  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const focusInlineAddRow = () => {
    if (!canEdit) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => {
      inlineAddInputRef.current?.scrollIntoView({
        block: 'nearest',
        behavior: reducedMotion ? 'auto' : 'smooth',
      });
      inlineAddInputRef.current?.focus();
    });
  };

  const handleInlineAddSubmit = () => {
    if (!canEdit) return;
    const trimmed = inlineDraft.trim();
    if (!trimmed) return;
    if (activeTable === 'initiatives') {
      addBaseRecord(asset.id, trimmed, 'Product', {
        stage: stageFilter !== 'all' ? stageFilter : 'Backlog',
        priority: priorityFilter !== 'all' ? priorityFilter : 'P1',
        position: 'end',
      });
    } else if (activeTable === 'accounts') {
      addBaseAccount({
        baseAssetId: asset.id,
        name: trimmed,
        segment: segmentFilter !== 'all' ? segmentFilter : 'Mid-Market',
        health: healthFilter !== 'all' ? healthFilter : 'Healthy',
      });
    } else if (activeTable === 'milestones') {
      const targetRecordId = rows[0]?.id;
      if (!targetRecordId) return;
      addBaseMilestone({
        baseAssetId: asset.id,
        recordId: targetRecordId,
        title: trimmed,
        status: msStatusFilter !== 'all' ? msStatusFilter : 'Planned',
      });
    }
    setInlineDraft('');
  };

  const handleAddField = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (!newFieldName.trim()) return;
    const parsedOptions =
      newFieldType === 'select'
        ? newFieldOptionsText
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    addBaseCustomField(asset.id, newFieldName.trim(), newFieldType, parsedOptions);
    setNewFieldName('');
    setNewFieldType('text');
    setNewFieldOptionsText('');
    setAddFieldOpen(false);
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const allVisibleSelected =
    activeTable === 'initiatives' &&
    visibleRows.length > 0 &&
    visibleRows.every((r) => selectedIds.includes(r.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(visibleRows.map((r) => r.id));
    }
  };

  const rowHeightCls = ROW_HEIGHT_CLASS[rowHeight];

  // Options for Group By and Sort per activeTable
  const groupByOptions = useMemo<SelectOption[]>(() => {
    if (activeTable === 'initiatives') {
      return [
        { value: 'none', label: 'None' },
        { value: 'stage', label: 'Stage' },
        { value: 'priority', label: 'Priority' },
        { value: 'department', label: 'Department' },
        { value: 'account', label: 'Account' },
      ];
    }
    if (activeTable === 'accounts') {
      return [
        { value: 'none', label: 'None' },
        { value: 'health', label: 'Health' },
        { value: 'segment', label: 'Segment' },
      ];
    }
    return [
      { value: 'none', label: 'None' },
      { value: 'status', label: 'Status' },
      { value: 'initiative', label: 'Initiative' },
    ];
  }, [activeTable]);

  const sortOptions = useMemo<SelectOption[]>(() => {
    if (activeTable === 'initiatives') {
      return [
        { value: 'none', label: 'None' },
        { value: 'title_asc', label: 'Title A–Z' },
        { value: 'priority', label: 'Priority (P0 → P2)' },
        { value: 'budget_desc', label: 'Budget High → Low' },
        { value: 'target_date', label: 'Target Date' },
      ];
    }
    if (activeTable === 'accounts') {
      return [
        { value: 'none', label: 'None' },
        { value: 'name_asc', label: 'Account A–Z' },
        { value: 'arr_desc', label: 'ARR High → Low' },
        { value: 'health', label: 'Health' },
      ];
    }
    return [
      { value: 'none', label: 'None' },
      { value: 'title_asc', label: 'Milestone A–Z' },
      { value: 'due_date', label: 'Due Date' },
      { value: 'status', label: 'Status' },
    ];
  }, [activeTable]);

  // Hideable fields definitions per activeTable (non-primary columns)
  const toggleableFields = useMemo(() => {
    if (activeTable === 'initiatives') {
      return [
        { key: 'owner', label: 'Owner' },
        { key: 'account', label: 'Account' },
        { key: 'department', label: 'Department' },
        { key: 'stage', label: 'Stage' },
        { key: 'priority', label: 'Priority' },
        { key: 'budget', label: 'Budget' },
        { key: 'targetDate', label: 'Target Date' },
        { key: 'milestones', label: 'Milestones' },
        { key: 'aiSummary', label: 'AI Summary' },
        ...customFields.map((f) => ({ key: f.id, label: f.name })),
      ];
    }
    if (activeTable === 'accounts') {
      return [
        { key: 'segment', label: 'Segment' },
        { key: 'region', label: 'Region' },
        { key: 'owner', label: 'Owner' },
        { key: 'health', label: 'Health' },
        { key: 'arr', label: 'ARR' },
        { key: 'initiatives', label: 'Initiatives' },
        { key: 'linkedBudget', label: 'Linked Budget' },
      ];
    }
    return [
      { key: 'initiative', label: 'Linked Initiative' },
      { key: 'owner', label: 'Owner' },
      { key: 'dueDate', label: 'Due Date' },
      { key: 'status', label: 'Status' },
    ];
  }, [activeTable, customFields]);

  const isFieldVisible = (key: string) => !hiddenFields.includes(key);

  const toggleFieldVisibility = (key: string) => {
    setHiddenFields((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const hiddenCount = useMemo(
    () => toggleableFields.filter((f) => hiddenFields.includes(f.key)).length,
    [toggleableFields, hiddenFields]
  );

  // Footer calculations
  const visibleCount =
    activeTable === 'initiatives'
      ? visibleRows.length
      : activeTable === 'accounts'
        ? visibleAccounts.length
        : visibleMilestones.length;

  const totalCount =
    activeTable === 'initiatives'
      ? rows.length
      : activeTable === 'accounts'
        ? accounts.length
        : milestones.length;

  const budgetAggregationText = useMemo(() => {
    const vals = visibleRows.map((r) => r.budget || 0);
    if (aggregationMode === 'filled') {
      const filled = visibleRows.filter((r) => (r.budget || 0) > 0).length;
      return `${filled}/${visibleRows.length}`;
    }
    if (vals.length === 0) return '$0';
    if (aggregationMode === 'sum') return `$${vals.reduce((a, b) => a + b, 0).toLocaleString()}`;
    if (aggregationMode === 'average') {
      return `$${Math.round(vals.reduce((a, b) => a + b, 0) / vals.length).toLocaleString()}`;
    }
    if (aggregationMode === 'max') return `$${Math.max(...vals).toLocaleString()}`;
    return `$${Math.min(...vals).toLocaleString()}`;
  }, [visibleRows, aggregationMode]);

  const arrAggregationText = useMemo(() => {
    const vals = visibleAccounts.map((a) => a.arr || 0);
    if (aggregationMode === 'filled') {
      const filled = visibleAccounts.filter((a) => (a.arr || 0) > 0).length;
      return `${filled}/${visibleAccounts.length}`;
    }
    if (vals.length === 0) return '$0';
    if (aggregationMode === 'sum') return `$${vals.reduce((a, b) => a + b, 0).toLocaleString()}`;
    if (aggregationMode === 'average') {
      return `$${Math.round(vals.reduce((a, b) => a + b, 0) / vals.length).toLocaleString()}`;
    }
    if (aggregationMode === 'max') return `$${Math.max(...vals).toLocaleString()}`;
    return `$${Math.min(...vals).toLocaleString()}`;
  }, [visibleAccounts, aggregationMode]);

  const completedMilestonesCount = useMemo(
    () => visibleMilestones.filter((m) => m.status === 'Completed').length,
    [visibleMilestones]
  );

  const visibleCoreInitiativeKeys = [
    'stage',
    'priority',
    'owner',
    'account',
    'department',
    'budget',
    'targetDate',
    'milestones',
    'aiSummary',
  ].filter((k) => !hiddenFields.includes(k));
  const visibleCustomFields = customFields.filter((f) => !hiddenFields.includes(f.id));
  const initiativesColCount =
    2 + visibleCoreInitiativeKeys.length + visibleCustomFields.length + (canEdit ? 1 : 0);

  const visibleAccountKeys = [
    'segment',
    'region',
    'owner',
    'health',
    'arr',
    'initiatives',
    'linkedBudget',
  ].filter((k) => !hiddenFields.includes(k));
  const accountsColCount = 2 + visibleAccountKeys.length;

  const visibleMilestoneKeys = ['initiative', 'owner', 'dueDate', 'status'].filter(
    (k) => !hiddenFields.includes(k)
  );
  const milestonesColCount = 2 + visibleMilestoneKeys.length;

  // Render an initiative row
  const renderInitiativeRow = (rec: BaseRecord, rowIndex: number) => {
    const isChecked = canEdit && selectedIds.includes(rec.id);
    const linkedMs = milestones.filter((m) => m.recordId === rec.id);
    const completedMs = linkedMs.filter((m) => m.status === 'Completed').length;

    return (
      <tr
        key={rec.id}
        className={`group ${rowHeightCls} transition-colors duration-100 ${
          isChecked ? 'bg-primary/[0.04]' : 'bg-card hover:bg-muted/25'
        }`}
      >
        {/* Row Index + Checkbox (Frozen left-0) */}
        <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r border-b border-border/80 p-0 text-center align-middle select-none">
          <div className="relative flex items-center justify-center w-12 h-full">
            <span
              className={`text-xs font-mono text-muted-foreground tabular-nums ${
                !canEdit
                  ? ''
                  : isChecked
                    ? 'hidden'
                    : 'group-hover:hidden group-focus-within:hidden'
              }`}
            >
              {rowIndex + 1}
            </span>
            {canEdit && (
              <input
                type="checkbox"
                checked={isChecked}
                onChange={() => toggleSelectRow(rec.id)}
                aria-label={`Select ${rec.title}`}
                className={`h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer ${
                  isChecked ? 'block' : 'hidden group-hover:block group-focus-within:block'
                }`}
              />
            )}
          </div>
        </td>

        {/* Title + hover Open drawer button (Frozen left-12) */}
        <td className="sticky left-12 z-20 w-[270px] min-w-[270px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r-2 border-r-border border-b border-b-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
          <SpreadsheetInput
            type="text"
            readOnly={!canEdit}
            value={rec.title}
            onValueChange={(next) => updateBaseRecord(rec.id, { title: next })}
            aria-label={`Title for ${rec.title}`}
            className="w-full h-full bg-transparent px-3 pr-18 text-sm font-medium text-foreground focus:outline-none truncate"
          />
          <button
            type="button"
            onClick={() => onOpenRecordDrawer(rec.id)}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 rounded border border-border bg-card/95 backdrop-blur-xs px-2 py-0.5 text-xs font-medium text-foreground shadow-2xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:border-primary/45 hover:text-primary transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
            title="Open record details"
          >
            <PanelRightOpen className="h-3 w-3" />
            <span>Open</span>
          </button>
        </td>

        {/* Stage */}
        {isFieldVisible('stage') && (
          <td className="w-[146px] min-w-[146px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={rec.stage}
              onValueChange={(next) => updateBaseRecordStage(rec.id, next)}
              options={STAGE_OPTIONS}
              aria-label={`Stage for ${rec.title}`}
              renderValue={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium leading-tight ${stagePillClass(
                    rec.stage
                  )}`}
                >
                  {opt?.label ?? rec.stage}
                </span>
              )}
              renderOption={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${stagePillClass(
                    opt.value
                  )}`}
                >
                  {opt.label}
                </span>
              )}
            />
          </td>
        )}

        {/* Priority */}
        {isFieldVisible('priority') && (
          <td className="w-[144px] min-w-[144px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={rec.priority}
              onValueChange={(next) => updateBaseRecord(rec.id, { priority: next })}
              options={PRIORITY_OPTIONS}
              aria-label={`Priority for ${rec.title}`}
              renderValue={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium leading-tight tabular-nums ${priorityPillClass(
                    rec.priority
                  )}`}
                >
                  {opt?.label ?? priorityLabel(rec.priority)}
                </span>
              )}
              renderOption={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums ${priorityPillClass(
                    opt.value
                  )}`}
                >
                  {opt.label}
                </span>
              )}
            />
          </td>
        )}

        {/* Owner */}
        {isFieldVisible('owner') && (
          <td className="w-[168px] min-w-[168px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={rec.ownerId}
              onValueChange={(next) => updateBaseRecord(rec.id, { ownerId: next })}
              options={userSelectOptions}
              aria-label={`Owner for ${rec.title}`}
              popupClassName="min-w-52"
              renderValue={() => {
                const owner = getUserById(rec.ownerId);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={owner} size="xs" />
                    <span className="text-sm text-foreground truncate">{owner.name}</span>
                  </span>
                );
              }}
              renderOption={(opt) => {
                const u = getUserById(opt.value);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={u} size="xs" />
                    <span className="text-sm text-foreground truncate">{u.name}</span>
                  </span>
                );
              }}
            />
          </td>
        )}

        {/* Account (Relation) */}
        {isFieldVisible('account') && (
          <td className="w-[180px] min-w-[180px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={rec.accountId ?? '__none__'}
              onValueChange={(next) =>
                updateBaseRecord(rec.id, {
                  accountId: next === '__none__' ? undefined : next,
                })
              }
              options={accountSelectOptions}
              aria-label={`Account for ${rec.title}`}
              popupClassName="min-w-52"
              renderValue={() => {
                const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                if (!acc) {
                  return <span className="text-xs text-muted-foreground">Unassigned</span>;
                }
                return (
                  <span className="inline-flex items-center gap-1.5 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground max-w-full truncate">
                    <Building2 className="h-3 w-3 text-primary shrink-0" />
                    <span className="truncate">{acc.name}</span>
                  </span>
                );
              }}
            />
          </td>
        )}

        {/* Department */}
        {isFieldVisible('department') && (
          <td className="w-[138px] min-w-[138px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <SpreadsheetInput
              type="text"
              readOnly={!canEdit}
              value={rec.department}
              onValueChange={(next) => updateBaseRecord(rec.id, { department: next })}
              aria-label={`Department for ${rec.title}`}
              className="w-full h-full bg-transparent px-3 text-sm text-foreground focus:outline-none"
            />
          </td>
        )}

        {/* Budget */}
        {isFieldVisible('budget') && (
          <td className="w-[132px] min-w-[132px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <div className="flex items-center h-full px-3 gap-1">
              <span className="text-xs font-mono text-muted-foreground select-none">$</span>
              <SpreadsheetInput
                type="number"
                min={0}
                readOnly={!canEdit}
                value={rec.budget}
                onValueChange={(next) => {
                  const parsed = Number(next);
                  updateBaseRecord(rec.id, {
                    budget: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
                  });
                }}
                aria-label={`Budget for ${rec.title}`}
                className="w-full h-full bg-transparent text-sm font-mono tabular-nums text-foreground focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </div>
          </td>
        )}

        {/* Target Date */}
        {isFieldVisible('targetDate') && (
          <td className="w-[152px] min-w-[152px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <DatePicker
              variant="cell"
              clearable
              value={rec.targetDate}
              onValueChange={(next) => updateBaseRecord(rec.id, { targetDate: next })}
              disabled={!canEdit}
              placeholder="—"
              weekStartsOn={organization.calendarSettings.weekStartsOn}
              workingDays={organization.calendarSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label={`Target date for ${rec.title}`}
            />
          </td>
        )}

        {/* Milestones (Rollup fx) */}
        {isFieldVisible('milestones') && (
          <td className="w-[176px] min-w-[176px] border-r border-b border-border/80 px-3 py-0 align-middle bg-muted/[0.12]">
            {linkedMs.length > 0 ? (
              <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono tabular-nums text-foreground/85 whitespace-nowrap">
                <Flag className="h-3 w-3 text-primary shrink-0" />
                {linkedMs.length} {linkedMs.length === 1 ? 'milestone' : 'milestones'}
                {completedMs > 0 && (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    · {completedMs} done
                  </span>
                )}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground/70">0 milestones</span>
            )}
          </td>
        )}

        {/* AI Summary */}
        {isFieldVisible('aiSummary') && (
          <td className="min-w-[240px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <SpreadsheetInput
              type="text"
              readOnly={!canEdit}
              value={rec.aiFieldSummary}
              placeholder="Add or run AI Summarize..."
              onValueChange={(val) => {
                updateBaseRecord(rec.id, {
                  aiFieldSummary: val,
                  aiFilled: Boolean(val.trim()),
                });
              }}
              aria-label={`AI Summary for ${rec.title}`}
              className="w-full h-full bg-transparent px-3 text-sm text-foreground/90 placeholder:text-muted-foreground/60 focus:outline-none truncate"
            />
          </td>
        )}

        {/* Custom Fields */}
        {visibleCustomFields.map((field) => {
          const val = rec.customFields?.[field.id] ?? '';
          if (field.type === 'select') {
            const opts: SelectOption[] = [
              { value: '__empty__', label: '—' },
              ...(field.options ?? []).map((o) => ({ value: o, label: o })),
            ];
            return (
              <td
                key={field.id}
                className="w-[156px] min-w-[156px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]"
              >
                <Select
                  variant="cell"
                  disabled={!canEdit}
                  value={val || '__empty__'}
                  onValueChange={(next) =>
                    updateBaseRecordCustomField(
                      rec.id,
                      field.id,
                      next === '__empty__' ? '' : next
                    )
                  }
                  options={opts}
                  aria-label={`${field.name} for ${rec.title}`}
                  renderValue={() =>
                    val ? (
                      <span className="inline-flex items-center rounded-full border border-border bg-muted/70 px-2 py-0.5 text-xs font-medium text-foreground">
                        {val}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground/60">—</span>
                    )
                  }
                />
              </td>
            );
          }

          return (
            <td
              key={field.id}
              className="w-[156px] min-w-[156px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]"
            >
              <SpreadsheetInput
                type={field.type === 'number' ? 'number' : 'text'}
                readOnly={!canEdit}
                value={val}
                placeholder="—"
                onValueChange={(next) =>
                  updateBaseRecordCustomField(rec.id, field.id, next)
                }
                aria-label={`${field.name} for ${rec.title}`}
                className={`w-full h-full bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none ${
                  field.type === 'number'
                    ? 'font-mono tabular-nums [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none'
                    : ''
                }`}
              />
            </td>
          );
        })}

        {/* Trailing spacer cell under "+" column */}
        {canEdit && <td className="w-11 min-w-[44px] border-b border-border/80 bg-muted/[0.06]" />}
      </tr>
    );
  };

  // Render an account row
  const renderAccountRow = (acc: BaseAccount, rowIndex: number) => {
    const linkedRows = rows.filter((r) => r.accountId === acc.id);
    const linkedBudget = linkedRows.reduce((sum, r) => sum + (r.budget || 0), 0);

    return (
      <tr key={acc.id} className={`group ${rowHeightCls} bg-card hover:bg-muted/25 transition-colors duration-100`}>
        <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r border-b border-border/80 p-0 text-center align-middle select-none">
          <span className="text-xs font-mono text-muted-foreground tabular-nums">
            {rowIndex + 1}
          </span>
        </td>

        {/* Account Name (Frozen left-12) */}
        <td className="sticky left-12 z-20 w-[220px] min-w-[220px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r-2 border-r-border border-b border-b-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
          <div className="flex items-center h-full pl-3">
            <Building2 className="h-3.5 w-3.5 text-primary shrink-0" />
            <SpreadsheetInput
              type="text"
              readOnly={!canEdit}
              value={acc.name}
              onValueChange={(next) => updateBaseAccount(acc.id, { name: next })}
              aria-label={`Account name for ${acc.name}`}
              className="w-full h-full bg-transparent px-2.5 text-sm font-medium text-foreground focus:outline-none"
            />
          </div>
        </td>

        {/* Segment */}
        {isFieldVisible('segment') && (
          <td className="w-[148px] min-w-[148px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={acc.segment}
              onValueChange={(next) => updateBaseAccount(acc.id, { segment: next })}
              options={SEGMENT_OPTIONS}
              aria-label={`Segment for ${acc.name}`}
              renderValue={(opt) => (
                <span className="inline-flex items-center rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground">
                  {opt?.label ?? acc.segment}
                </span>
              )}
            />
          </td>
        )}

        {/* Region */}
        {isFieldVisible('region') && (
          <td className="w-[155px] min-w-[155px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <SpreadsheetInput
              type="text"
              readOnly={!canEdit}
              value={acc.region}
              onValueChange={(next) => updateBaseAccount(acc.id, { region: next })}
              aria-label={`Region for ${acc.name}`}
              className="w-full h-full bg-transparent px-3 text-sm text-foreground focus:outline-none"
            />
          </td>
        )}

        {/* Owner */}
        {isFieldVisible('owner') && (
          <td className="w-[168px] min-w-[168px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={acc.ownerId}
              onValueChange={(next) => updateBaseAccount(acc.id, { ownerId: next })}
              options={userSelectOptions}
              aria-label={`Owner for ${acc.name}`}
              popupClassName="min-w-52"
              renderValue={() => {
                const owner = getUserById(acc.ownerId);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={owner} size="xs" />
                    <span className="text-sm text-foreground truncate">{owner.name}</span>
                  </span>
                );
              }}
              renderOption={(opt) => {
                const u = getUserById(opt.value);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={u} size="xs" />
                    <span className="text-sm text-foreground truncate">{u.name}</span>
                  </span>
                );
              }}
            />
          </td>
        )}

        {/* Health */}
        {isFieldVisible('health') && (
          <td className="w-[144px] min-w-[144px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={acc.health}
              onValueChange={(next) => updateBaseAccount(acc.id, { health: next })}
              options={HEALTH_OPTIONS}
              aria-label={`Health for ${acc.name}`}
              renderValue={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${healthPillClass(
                    acc.health
                  )}`}
                >
                  {opt?.label ?? acc.health}
                </span>
              )}
              renderOption={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${healthPillClass(
                    opt.value
                  )}`}
                >
                  {opt.label}
                </span>
              )}
            />
          </td>
        )}

        {/* ARR */}
        {isFieldVisible('arr') && (
          <td className="w-[144px] min-w-[144px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <div className="flex items-center h-full px-3 gap-1">
              <span className="text-xs font-mono text-muted-foreground select-none">$</span>
              <SpreadsheetInput
                type="number"
                min={0}
                readOnly={!canEdit}
                value={acc.arr}
                onValueChange={(next) => {
                  const parsed = Number(next);
                  updateBaseAccount(acc.id, {
                    arr: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
                  });
                }}
                aria-label={`ARR for ${acc.name}`}
                className="w-full h-full bg-transparent text-sm font-mono tabular-nums text-foreground focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </div>
          </td>
        )}

        {/* Initiatives (Rollup fx) */}
        {isFieldVisible('initiatives') && (
          <td className="w-[140px] min-w-[140px] border-r border-b border-border/80 px-3 py-0 align-middle bg-muted/[0.12]">
            <span className="inline-flex items-center rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono tabular-nums text-foreground">
              <NumberFlow value={linkedRows.length} />
            </span>
          </td>
        )}

        {/* Linked Budget (Rollup fx) */}
        {isFieldVisible('linkedBudget') && (
          <td className="w-[160px] min-w-[160px] border-r border-b border-border/80 px-3 py-0 align-middle font-mono font-semibold text-sm tabular-nums text-foreground bg-muted/[0.12]">
            $<NumberFlow value={linkedBudget} />
          </td>
        )}
      </tr>
    );
  };

  // Render a milestone row
  const renderMilestoneRow = (ms: BaseMilestone, rowIndex: number) => {
    return (
      <tr key={ms.id} className={`group ${rowHeightCls} bg-card hover:bg-muted/25 transition-colors duration-100`}>
        <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r border-b border-border/80 p-0 text-center align-middle select-none">
          <span className="text-xs font-mono text-muted-foreground tabular-nums">
            {rowIndex + 1}
          </span>
        </td>

        {/* Milestone Title (Frozen left-12) */}
        <td className="sticky left-12 z-20 w-[250px] min-w-[250px] bg-card group-hover:bg-muted/35 backdrop-blur-xs border-r-2 border-r-border border-b border-b-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
          <div className="flex items-center h-full pl-3">
            <Flag className="h-3.5 w-3.5 text-primary shrink-0" />
            <SpreadsheetInput
              type="text"
              readOnly={!canEdit}
              value={ms.title}
              onValueChange={(next) => updateBaseMilestone(ms.id, { title: next })}
              aria-label={`Milestone title for ${ms.title}`}
              className="w-full h-full bg-transparent px-2.5 text-sm font-medium text-foreground focus:outline-none"
            />
          </div>
        </td>

        {/* Linked Initiative (Relation) */}
        {isFieldVisible('initiative') && (
          <td className="min-w-[230px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={ms.recordId}
              onValueChange={(next) => updateBaseMilestone(ms.id, { recordId: next })}
              options={initiativeSelectOptions}
              aria-label={`Linked initiative for ${ms.title}`}
              popupClassName="min-w-60"
              renderValue={() => {
                const parentRec = recordMap.get(ms.recordId);
                if (!parentRec) {
                  return <span className="text-xs text-muted-foreground">Unlinked</span>;
                }
                return (
                  <span className="inline-flex items-center gap-1.5 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground max-w-full truncate">
                    <Link2 className="h-3 w-3 text-primary shrink-0" />
                    <span className="truncate">{parentRec.title}</span>
                  </span>
                );
              }}
            />
          </td>
        )}

        {/* Owner */}
        {isFieldVisible('owner') && (
          <td className="w-[168px] min-w-[168px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={ms.ownerId}
              onValueChange={(next) => updateBaseMilestone(ms.id, { ownerId: next })}
              options={userSelectOptions}
              aria-label={`Owner for ${ms.title}`}
              popupClassName="min-w-52"
              renderValue={() => {
                const owner = getUserById(ms.ownerId);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={owner} size="xs" />
                    <span className="text-sm text-foreground truncate">{owner.name}</span>
                  </span>
                );
              }}
              renderOption={(opt) => {
                const u = getUserById(opt.value);
                return (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <UserAvatar user={u} size="xs" />
                    <span className="text-sm text-foreground truncate">{u.name}</span>
                  </span>
                );
              }}
            />
          </td>
        )}

        {/* Due Date */}
        {isFieldVisible('dueDate') && (
          <td className="w-[152px] min-w-[152px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <DatePicker
              variant="cell"
              clearable
              value={ms.dueDate}
              onValueChange={(next) => updateBaseMilestone(ms.id, { dueDate: next })}
              disabled={!canEdit}
              placeholder="—"
              weekStartsOn={organization.calendarSettings.weekStartsOn}
              workingDays={organization.calendarSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label={`Due date for ${ms.title}`}
            />
          </td>
        )}

        {/* Status */}
        {isFieldVisible('status') && (
          <td className="w-[152px] min-w-[152px] border-r border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]">
            <Select
              variant="cell"
              disabled={!canEdit}
              value={ms.status}
              onValueChange={(next) => updateBaseMilestone(ms.id, { status: next })}
              options={MILESTONE_STATUS_OPTIONS}
              aria-label={`Status for ${ms.title}`}
              renderValue={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${milestoneStatusPillClass(
                    ms.status
                  )}`}
                >
                  {opt?.label ?? ms.status}
                </span>
              )}
              renderOption={(opt) => (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${milestoneStatusPillClass(
                    opt.value
                  )}`}
                >
                  {opt.label}
                </span>
              )}
            />
          </td>
        )}
      </tr>
    );
  };

  let runningRowIndex = 0;

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-background">
      {/* Bar 2 (h-10 / 40px): Unified Slim View & Action Toolbar */}
      <div className="h-10 px-4 border-b border-border bg-card flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 min-w-0">
          {/* Saved View Switcher Popover */}
          <Popover.Root
            open={savedViewsOpen}
            onOpenChange={(open) => {
              setSavedViewsOpen(open);
              if (!open) setSavingNewView(false);
            }}
          >
            <Tooltip content="Switch or save view">
              <Popover.Trigger
                aria-label="Saved views"
                className="inline-flex items-center gap-1.5 h-7 max-w-[190px] rounded-md border border-border/80 bg-muted/40 px-2 text-xs font-medium text-foreground hover:bg-muted/80 select-none cursor-pointer transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0"
              >
                <Bookmark className="h-3.5 w-3.5 text-primary shrink-0" />
                <span className="truncate">{activeSavedView?.name ?? 'All Records'}</span>
                {isViewModified && (
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0"
                    aria-label="View modified"
                  />
                )}
                <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className={`w-72 space-y-2 ${POPOVER_SURFACE_CLASS}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Saved Views</span>
                    {isViewModified && activeSavedView && (
                      <button
                        type="button"
                        onClick={() => handleSelectSavedView(activeSavedView)}
                        className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                      >
                        Reset changes
                      </button>
                    )}
                  </div>

                  <div className="space-y-0.5 max-h-52 overflow-y-auto">
                    {viewsForTable.map((viewItem) => {
                      const isActive = activeViewId === viewItem.id;
                      return (
                        <button
                          key={viewItem.id}
                          type="button"
                          onClick={() => handleSelectSavedView(viewItem)}
                          className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                            isActive
                              ? 'bg-primary/10 text-primary'
                              : 'text-foreground hover:bg-muted/70'
                          }`}
                        >
                          <span className="inline-flex items-center gap-2 min-w-0">
                            <Bookmark
                              className={`h-3.5 w-3.5 shrink-0 ${
                                isActive ? 'text-primary' : 'text-muted-foreground'
                              }`}
                            />
                            <span className="truncate">{viewItem.name}</span>
                          </span>
                          {isActive && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                        </button>
                      );
                    })}
                  </div>

                  <div className="border-t border-border pt-2">
                    {!savingNewView ? (
                      <button
                        type="button"
                        onClick={() => setSavingNewView(true)}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-primary hover:bg-primary/10 transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>Save current view...</span>
                      </button>
                    ) : (
                      <form onSubmit={handleSaveNewView} className="space-y-2 pt-0.5">
                        <p className="text-[11px] text-muted-foreground leading-snug tabular-nums">
                          Captures Filter ({activeFilterCount}), Group ({groupBy}), Sort ({sortBy}), Hidden ({hiddenCount}), {ROW_HEIGHT_LABEL[rowHeight]}.
                        </p>
                        <input
                          type="text"
                          autoFocus
                          value={newViewName}
                          onChange={(e) => setNewViewName(e.target.value)}
                          placeholder="View name (e.g. Q4 Focus)..."
                          className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                        />
                        <div className="flex justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => {
                              setSavingNewView(false);
                              setNewViewName('');
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="submit"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={!newViewName.trim()}
                          >
                            Save
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <div className="h-3.5 w-px bg-border mx-1 shrink-0" />

          {/* Concise + Add */}
          {canEdit && (
            <Tooltip content="Add new record">
              <Button
                variant="ghost"
                size="sm"
                onClick={focusInlineAddRow}
                className="h-7 px-2 text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add</span>
              </Button>
            </Tooltip>
          )}

          {/* Customize / Hide Fields Popover */}
          <Popover.Root>
            <Tooltip content="Customize fields">
              <Popover.Trigger
                aria-label="Customize fields"
                className={`inline-flex items-center justify-center gap-1 h-7 rounded-md border text-xs font-medium select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0 ${
                  hiddenCount > 0
                    ? 'px-2 border-primary/30 bg-primary/10 text-primary'
                    : 'w-7 border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                }`}
              >
                <Columns3 className="h-3.5 w-3.5" />
                {hiddenCount > 0 && (
                  <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-mono tabular-nums font-semibold text-primary">
                    {hiddenCount}
                  </span>
                )}
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className={`w-64 space-y-2.5 ${POPOVER_SURFACE_CLASS}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Customize fields</span>
                    {hiddenCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const tableKeys = new Set(toggleableFields.map((f) => f.key));
                          setHiddenFields((prev) => prev.filter((k) => !tableKeys.has(k)));
                        }}
                        className="text-xs font-medium text-primary hover:underline cursor-pointer"
                      >
                        Show all
                      </button>
                    )}
                  </div>
                  <div className="max-h-64 overflow-y-auto divide-y divide-border/50 pr-0.5">
                    {toggleableFields.map((field) => {
                      const visible = !hiddenFields.includes(field.key);
                      return (
                        <div
                          key={field.key}
                          className="flex items-center justify-between gap-2 py-1.5"
                        >
                          <span className="text-xs text-foreground truncate">{field.label}</span>
                          <Switch
                            checked={visible}
                            onCheckedChange={() => toggleFieldVisibility(field.key)}
                            aria-label={`Toggle ${field.label} column`}
                          />
                        </div>
                      );
                    })}
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Filter Popover */}
          <Popover.Root>
            <Tooltip content="Filter records">
              <Popover.Trigger
                aria-label="Filter records"
                className={`inline-flex items-center justify-center gap-1 h-7 rounded-md border text-xs font-medium select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0 ${
                  activeFilterCount > 0
                    ? 'px-2 border-primary/30 bg-primary/10 text-primary'
                    : 'w-7 border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                }`}
              >
                <Filter className="h-3.5 w-3.5" />
                {activeFilterCount > 0 && (
                  <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-mono tabular-nums font-semibold text-primary">
                    {activeFilterCount}
                  </span>
                )}
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className={`w-72 space-y-3 ${POPOVER_SURFACE_CLASS}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Filter records</span>
                    {activeFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={clearFilters}
                        className="text-xs font-medium text-primary hover:underline cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>

                  {activeTable === 'initiatives' && (
                    <div className="space-y-2.5">
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Stage</label>
                        <Select
                          size="sm"
                          value={stageFilter}
                          onValueChange={setStageFilter}
                          options={[{ value: 'all', label: 'All Stages' }, ...STAGE_OPTIONS]}
                          aria-label="Filter by stage"
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Priority</label>
                        <Select
                          size="sm"
                          value={priorityFilter}
                          onValueChange={setPriorityFilter}
                          options={[{ value: 'all', label: 'All Priorities' }, ...PRIORITY_OPTIONS]}
                          aria-label="Filter by priority"
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Department</label>
                        <Select
                          size="sm"
                          value={departmentFilter}
                          onValueChange={setDepartmentFilter}
                          options={departmentFilterOptions}
                          aria-label="Filter by department"
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {activeTable === 'accounts' && (
                    <div className="space-y-2.5">
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Segment</label>
                        <Select
                          size="sm"
                          value={segmentFilter}
                          onValueChange={setSegmentFilter}
                          options={[{ value: 'all', label: 'All Segments' }, ...SEGMENT_OPTIONS]}
                          aria-label="Filter by segment"
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Health</label>
                        <Select
                          size="sm"
                          value={healthFilter}
                          onValueChange={setHealthFilter}
                          options={[{ value: 'all', label: 'All Health States' }, ...HEALTH_OPTIONS]}
                          aria-label="Filter by health"
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {activeTable === 'milestones' && (
                    <div className="space-y-2.5">
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">Status</label>
                        <Select
                          size="sm"
                          value={msStatusFilter}
                          onValueChange={setMsStatusFilter}
                          options={[{ value: 'all', label: 'All Statuses' }, ...MILESTONE_STATUS_OPTIONS]}
                          aria-label="Filter by status"
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Group By Popover */}
          <Popover.Root>
            <Tooltip content="Group records">
              <Popover.Trigger
                aria-label="Group records"
                className={`inline-flex items-center justify-center gap-1 h-7 rounded-md border text-xs font-medium select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0 ${
                  groupBy !== 'none'
                    ? 'px-2 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : 'w-7 border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                {groupBy !== 'none' && (
                  <span className="text-[11px] font-medium capitalize">{groupBy}</span>
                )}
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className={`w-60 space-y-2.5 ${POPOVER_SURFACE_CLASS}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Group records by</span>
                    {groupBy !== 'none' && (
                      <button
                        type="button"
                        onClick={() => setGroupBy('none')}
                        className="text-xs font-medium text-primary hover:underline cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <Select
                    size="sm"
                    value={groupBy}
                    onValueChange={(next) => {
                      setGroupBy(next);
                      setCollapsedGroups({});
                    }}
                    options={groupByOptions}
                    aria-label="Group by field"
                    className="w-full"
                  />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Sort Popover */}
          <Popover.Root>
            <Tooltip content="Sort records">
              <Popover.Trigger
                aria-label="Sort records"
                className={`inline-flex items-center justify-center gap-1 h-7 rounded-md border text-xs font-medium select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0 ${
                  sortBy !== 'none'
                    ? 'px-2 border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                    : 'w-7 border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                }`}
              >
                <ArrowUpDown className="h-3.5 w-3.5" />
                {sortBy !== 'none' && (
                  <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-mono tabular-nums font-semibold">
                    1
                  </span>
                )}
              </Popover.Trigger>
            </Tooltip>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className={`w-60 space-y-2.5 ${POPOVER_SURFACE_CLASS}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Sort records by</span>
                    {sortBy !== 'none' && (
                      <button
                        type="button"
                        onClick={() => setSortBy('none')}
                        className="text-xs font-medium text-primary hover:underline cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <Select
                    size="sm"
                    value={sortBy}
                    onValueChange={setSortBy}
                    options={sortOptions}
                    aria-label="Sort by field"
                    className="w-full"
                  />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Row Height Toggle (icon-only with instant Tooltip) */}
          <Tooltip content={`Row height: ${ROW_HEIGHT_LABEL[rowHeight]}`}>
            <button
              type="button"
              onClick={cycleRowHeight}
              aria-label={`Row height: ${ROW_HEIGHT_LABEL[rowHeight]}`}
              className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground select-none cursor-pointer transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0"
            >
              <AlignJustify className="h-3.5 w-3.5" />
            </button>
          </Tooltip>

          {/* Contextual Delete (N) when checkboxes selected */}
          {canEdit && activeTable === 'initiatives' && selectedIds.length > 0 && (
            <Button
              variant="destructive"
              size="sm"
              className="h-7 px-2 text-xs tabular-nums ml-1"
              onClick={() => {
                deleteBaseRecords(selectedIds);
                setSelectedIds([]);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete ({selectedIds.length})
            </Button>
          )}
        </div>

        {/* Expandable Search Records */}
        <div className="flex items-center shrink-0">
          {searchExpanded || searchQuery ? (
            <div className="relative flex items-center">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onBlur={() => {
                  if (!searchQuery) setSearchExpanded(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSearchQuery('');
                    setSearchExpanded(false);
                  }
                }}
                placeholder="Search records..."
                aria-label="Search records"
                className="h-7 w-44 rounded-md border border-input bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary transition-[width,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]"
              />
              <Tooltip content="Clear search">
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setSearchExpanded(false);
                  }}
                  aria-label="Clear search"
                  className="absolute right-2 text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          ) : (
            <Tooltip content="Search records">
              <button
                type="button"
                onClick={() => setSearchExpanded(true)}
                aria-label="Search records"
                className="inline-flex items-center justify-center h-7 w-7 rounded-md text-muted-foreground hover:bg-muted/70 hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Spreadsheet Grid Container */}
      <div className="overflow-auto flex-1 pb-24">
        {activeTable === 'initiatives' && (
          <table className="w-full border-separate border-spacing-0 text-left text-sm min-w-max">
            <thead className="sticky top-0 z-20 bg-muted/95 backdrop-blur-xs">
              <tr className="h-9 text-xs font-medium text-muted-foreground">
                <th className="sticky left-0 z-30 w-12 min-w-[48px] max-w-[48px] bg-muted border-r border-b border-border/80 p-0 text-center align-middle">
                  <div className="w-12 flex items-center justify-center">
                    {canEdit ? (
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleSelectAll}
                        aria-label="Select all visible records"
                        className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer align-middle"
                      />
                    ) : (
                      '#'
                    )}
                  </div>
                </th>
                <th className="sticky left-12 z-30 w-[270px] min-w-[270px] bg-muted border-r-2 border-r-border border-b border-b-border/80 px-3 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    <Type className="h-3.5 w-3.5 shrink-0" />
                    <span>Title</span>
                  </span>
                </th>
                {isFieldVisible('stage') && (
                  <th className="w-[146px] min-w-[146px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Stage</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('priority') && (
                  <th className="w-[144px] min-w-[144px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Priority</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('owner') && (
                  <th className="w-[168px] min-w-[168px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <User className="h-3.5 w-3.5 shrink-0" />
                      <span>Owner</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('account') && (
                  <th className="w-[180px] min-w-[180px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Link2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Account</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('department') && (
                  <th className="w-[138px] min-w-[138px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Type className="h-3.5 w-3.5 shrink-0" />
                      <span>Department</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('budget') && (
                  <th className="w-[132px] min-w-[132px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <DollarSign className="h-3.5 w-3.5 shrink-0" />
                      <span>Budget</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('targetDate') && (
                  <th className="w-[152px] min-w-[152px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Calendar className="h-3.5 w-3.5 shrink-0" />
                      <span>Target Date</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('milestones') && (
                  <th className="w-[176px] min-w-[176px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Sigma className="h-3.5 w-3.5 shrink-0" />
                      <span>Milestones</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('aiSummary') && (
                  <th className="min-w-[240px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5 text-foreground/85">
                      <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                      <span>AI Summary</span>
                    </span>
                  </th>
                )}
                {visibleCustomFields.map((field) => (
                  <th
                    key={field.id}
                    className="w-[156px] min-w-[156px] border-r border-b border-border/80 px-3 font-medium"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {field.type === 'number' ? (
                        <Hash className="h-3.5 w-3.5 shrink-0" />
                      ) : field.type === 'select' ? (
                        <ListFilter className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <Type className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="truncate">{field.name}</span>
                    </span>
                  </th>
                ))}
                {/* Rightmost "+" Add Field Column Header */}
                {canEdit && (
                  <th className="w-11 min-w-[44px] border-b border-border/80 p-0 text-center">
                    <Popover.Root open={addFieldOpen} onOpenChange={setAddFieldOpen}>
                      <Tooltip content="Add Field">
                        <Popover.Trigger
                          aria-label="Add Field"
                          className="w-full h-9 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
                        >
                          <Plus className="h-4 w-4" />
                        </Popover.Trigger>
                      </Tooltip>
                      <Popover.Portal>
                        <Popover.Positioner sideOffset={6} align="end" className="z-50">
                          <Popover.Popup className={`w-72 ${POPOVER_SURFACE_CLASS}`}>
                            <form onSubmit={handleAddField} className="space-y-3">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-semibold text-foreground">Add Field</span>
                                <button
                                  type="button"
                                  onClick={() => setAddFieldOpen(false)}
                                  className="text-muted-foreground hover:text-foreground cursor-pointer"
                                  aria-label="Close Add Field"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  Field Name
                                </label>
                                <input
                                  type="text"
                                  autoFocus
                                  value={newFieldName}
                                  onChange={(e) => setNewFieldName(e.target.value)}
                                  placeholder="e.g. Region, Quarter, Confidence..."
                                  className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  Field Type
                                </label>
                                <Select
                                  size="sm"
                                  value={newFieldType}
                                  onValueChange={setNewFieldType}
                                  options={FIELD_TYPE_OPTIONS}
                                  aria-label="New field type"
                                  className="w-full"
                                />
                              </div>
                              {newFieldType === 'select' && (
                                <div className="space-y-1">
                                  <label className="text-[11px] font-medium text-muted-foreground">
                                    Options (comma-separated)
                                  </label>
                                  <input
                                    type="text"
                                    value={newFieldOptionsText}
                                    onChange={(e) => setNewFieldOptionsText(e.target.value)}
                                    placeholder="Option 1, Option 2, Option 3"
                                    className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                                  />
                                </div>
                              )}
                              <div className="flex justify-end gap-1.5 pt-1">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setAddFieldOpen(false)}
                                >
                                  Cancel
                                </Button>
                                <Button type="submit" size="sm" disabled={!newFieldName.trim()}>
                                  Add
                                </Button>
                              </div>
                            </form>
                          </Popover.Popup>
                        </Popover.Positioner>
                      </Popover.Portal>
                    </Popover.Root>
                  </th>
                )}
              </tr>
            </thead>

            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={initiativesColCount}
                    className="py-10 text-center text-sm text-muted-foreground border-b border-border/80"
                  >
                    {canEdit
                      ? 'No matching initiatives. Adjust filters or add a record below.'
                      : 'No matching initiatives.'}
                  </td>
                </tr>
              ) : initiativeGroups ? (
                initiativeGroups.map((group) => {
                  const isCollapsed = Boolean(collapsedGroups[group.key]);
                  return (
                    <React.Fragment key={group.key}>
                      <tr
                        onClick={() => toggleGroupCollapsed(group.key)}
                        className="h-9 bg-muted/40 border-b border-border hover:bg-muted/60 cursor-pointer select-none transition-colors"
                      >
                        <td colSpan={initiativesColCount} className="px-3 py-0">
                          <div className="flex items-center gap-2">
                            {isCollapsed ? (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            )}
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${group.pillClass}`}
                            >
                              {group.label}
                            </span>
                            <span className="text-xs font-mono tabular-nums text-muted-foreground">
                              {group.items.length} {group.items.length === 1 ? 'record' : 'records'}
                            </span>
                          </div>
                        </td>
                      </tr>
                      {!isCollapsed &&
                        group.items.map((rec) => renderInitiativeRow(rec, runningRowIndex++))}
                    </React.Fragment>
                  );
                })
              ) : (
                visibleRows.map((rec, idx) => renderInitiativeRow(rec, idx))
              )}

              {/* Bottom Inline "+ Add record" Ghost Row */}
              {canEdit && (
                <tr className={`${rowHeightCls} bg-muted/[0.12] hover:bg-muted/30 transition-colors`}>
                  <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card border-r border-b border-border/80 text-center text-muted-foreground">
                    <Plus className="h-3.5 w-3.5 mx-auto" />
                  </td>
                  <td
                    colSpan={initiativesColCount - 1}
                    className="border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]"
                  >
                    <div className="flex items-center h-full pr-3">
                      <input
                        ref={inlineAddInputRef}
                        type="text"
                        value={inlineDraft}
                        onChange={(e) => setInlineDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleInlineAddSubmit();
                          } else if (e.key === 'Escape') {
                            setInlineDraft('');
                            inlineAddInputRef.current?.blur();
                          }
                        }}
                        placeholder="+ Add record — type title and press Enter..."
                        aria-label="Add new initiative record inline"
                        className="w-full h-full bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
                      />
                      {inlineDraft.trim() && (
                        <Button size="sm" onClick={handleInlineAddSubmit} className="h-6 px-2 text-xs shrink-0">
                          Add
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}

        {activeTable === 'accounts' && (
          <table className="w-full border-separate border-spacing-0 text-left text-sm min-w-max">
            <thead className="sticky top-0 z-20 bg-muted/95 backdrop-blur-xs">
              <tr className="h-9 text-xs font-medium text-muted-foreground">
                <th className="sticky left-0 z-30 w-12 min-w-[48px] max-w-[48px] bg-muted border-r border-b border-border/80 p-0 text-center"><div className="w-12 flex items-center justify-center">#</div></th>
                <th className="sticky left-12 z-30 w-[220px] min-w-[220px] bg-muted border-r-2 border-r-border border-b border-b-border/80 px-3 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    <Type className="h-3.5 w-3.5 shrink-0" />
                    <span>Account Name</span>
                  </span>
                </th>
                {isFieldVisible('segment') && (
                  <th className="w-[148px] min-w-[148px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <ListFilter className="h-3.5 w-3.5 shrink-0" />
                      <span>Segment</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('region') && (
                  <th className="w-[155px] min-w-[155px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Type className="h-3.5 w-3.5 shrink-0" />
                      <span>Region</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('owner') && (
                  <th className="w-[168px] min-w-[168px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <User className="h-3.5 w-3.5 shrink-0" />
                      <span>Owner</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('health') && (
                  <th className="w-[144px] min-w-[144px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Health</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('arr') && (
                  <th className="w-[144px] min-w-[144px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <DollarSign className="h-3.5 w-3.5 shrink-0" />
                      <span>ARR</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('initiatives') && (
                  <th className="w-[140px] min-w-[140px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Sigma className="h-3.5 w-3.5 shrink-0" />
                      <span>Initiatives</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('linkedBudget') && (
                  <th className="w-[160px] min-w-[160px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Sigma className="h-3.5 w-3.5 shrink-0" />
                      <span>Linked Budget</span>
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {visibleAccounts.length === 0 ? (
                <tr>
                  <td
                    colSpan={accountsColCount}
                    className="py-10 text-center text-sm text-muted-foreground border-b border-border/80"
                  >
                    {canEdit
                      ? 'No matching accounts. Adjust filters or add an account below.'
                      : 'No matching accounts.'}
                  </td>
                </tr>
              ) : accountGroups ? (
                accountGroups.map((group) => {
                  const isCollapsed = Boolean(collapsedGroups[group.key]);
                  return (
                    <React.Fragment key={group.key}>
                      <tr
                        onClick={() => toggleGroupCollapsed(group.key)}
                        className="h-9 bg-muted/40 border-b border-border hover:bg-muted/60 cursor-pointer select-none transition-colors"
                      >
                        <td colSpan={accountsColCount} className="px-3 py-0">
                          <div className="flex items-center gap-2">
                            {isCollapsed ? (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            )}
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${group.pillClass}`}
                            >
                              {group.label}
                            </span>
                            <span className="text-xs font-mono tabular-nums text-muted-foreground">
                              {group.items.length} {group.items.length === 1 ? 'record' : 'records'}
                            </span>
                          </div>
                        </td>
                      </tr>
                      {!isCollapsed &&
                        group.items.map((acc) => renderAccountRow(acc, runningRowIndex++))}
                    </React.Fragment>
                  );
                })
              ) : (
                visibleAccounts.map((acc, idx) => renderAccountRow(acc, idx))
              )}

              {/* Bottom Inline "+ Add record" Ghost Row */}
              {canEdit && (
                <tr className={`${rowHeightCls} bg-muted/[0.12] hover:bg-muted/30 transition-colors`}>
                  <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card border-r border-b border-border/80 text-center text-muted-foreground">
                    <Plus className="h-3.5 w-3.5 mx-auto" />
                  </td>
                  <td
                    colSpan={accountsColCount - 1}
                    className="border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]"
                  >
                    <div className="flex items-center h-full pr-3">
                      <input
                        ref={inlineAddInputRef}
                        type="text"
                        value={inlineDraft}
                        onChange={(e) => setInlineDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleInlineAddSubmit();
                          } else if (e.key === 'Escape') {
                            setInlineDraft('');
                            inlineAddInputRef.current?.blur();
                          }
                        }}
                        placeholder="+ Add record — type account name and press Enter..."
                        aria-label="Add new account record inline"
                        className="w-full h-full bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
                      />
                      {inlineDraft.trim() && (
                        <Button size="sm" onClick={handleInlineAddSubmit} className="h-6 px-2 text-xs shrink-0">
                          Add
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}

        {activeTable === 'milestones' && (
          <table className="w-full border-separate border-spacing-0 text-left text-sm min-w-max">
            <thead className="sticky top-0 z-20 bg-muted/95 backdrop-blur-xs">
              <tr className="h-9 text-xs font-medium text-muted-foreground">
                <th className="sticky left-0 z-30 w-12 min-w-[48px] max-w-[48px] bg-muted border-r border-b border-border/80 p-0 text-center"><div className="w-12 flex items-center justify-center">#</div></th>
                <th className="sticky left-12 z-30 w-[250px] min-w-[250px] bg-muted border-r-2 border-r-border border-b border-b-border/80 px-3 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    <Type className="h-3.5 w-3.5 shrink-0" />
                    <span>Milestone</span>
                  </span>
                </th>
                {isFieldVisible('initiative') && (
                  <th className="min-w-[230px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Link2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Linked Initiative</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('owner') && (
                  <th className="w-[168px] min-w-[168px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <User className="h-3.5 w-3.5 shrink-0" />
                      <span>Owner</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('dueDate') && (
                  <th className="w-[152px] min-w-[152px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Calendar className="h-3.5 w-3.5 shrink-0" />
                      <span>Due Date</span>
                    </span>
                  </th>
                )}
                {isFieldVisible('status') && (
                  <th className="w-[152px] min-w-[152px] border-r border-b border-border/80 px-3 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Status</span>
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {visibleMilestones.length === 0 ? (
                <tr>
                  <td
                    colSpan={milestonesColCount}
                    className="py-10 text-center text-sm text-muted-foreground border-b border-border/80"
                  >
                    {canEdit
                      ? 'No matching milestones. Adjust filters or add a milestone below.'
                      : 'No matching milestones.'}
                  </td>
                </tr>
              ) : milestoneGroups ? (
                milestoneGroups.map((group) => {
                  const isCollapsed = Boolean(collapsedGroups[group.key]);
                  return (
                    <React.Fragment key={group.key}>
                      <tr
                        onClick={() => toggleGroupCollapsed(group.key)}
                        className="h-9 bg-muted/40 border-b border-border hover:bg-muted/60 cursor-pointer select-none transition-colors"
                      >
                        <td colSpan={milestonesColCount} className="px-3 py-0">
                          <div className="flex items-center gap-2">
                            {isCollapsed ? (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            )}
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${group.pillClass}`}
                            >
                              {group.label}
                            </span>
                            <span className="text-xs font-mono tabular-nums text-muted-foreground">
                              {group.items.length} {group.items.length === 1 ? 'record' : 'records'}
                            </span>
                          </div>
                        </td>
                      </tr>
                      {!isCollapsed &&
                        group.items.map((ms) => renderMilestoneRow(ms, runningRowIndex++))}
                    </React.Fragment>
                  );
                })
              ) : (
                visibleMilestones.map((ms, idx) => renderMilestoneRow(ms, idx))
              )}

              {/* Bottom Inline "+ Add record" Ghost Row */}
              {canEdit && (
                <tr className={`${rowHeightCls} bg-muted/[0.12] hover:bg-muted/30 transition-colors`}>
                  <td className="sticky left-0 z-20 w-12 min-w-[48px] max-w-[48px] bg-card border-r border-b border-border/80 text-center text-muted-foreground">
                    <Plus className="h-3.5 w-3.5 mx-auto" />
                  </td>
                  <td
                    colSpan={milestonesColCount - 1}
                    className="border-b border-border/80 p-0 focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]"
                  >
                    <div className="flex items-center h-full pr-3">
                      <input
                        ref={inlineAddInputRef}
                        type="text"
                        value={inlineDraft}
                        disabled={rows.length === 0}
                        onChange={(e) => setInlineDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleInlineAddSubmit();
                          } else if (e.key === 'Escape') {
                            setInlineDraft('');
                            inlineAddInputRef.current?.blur();
                          }
                        }}
                        placeholder={
                          rows.length === 0
                            ? 'Create an Initiative first to link a milestone...'
                            : '+ Add record — type milestone title and press Enter...'
                        }
                        aria-label="Add new milestone record inline"
                        className="w-full h-full bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:opacity-50"
                      />
                      {inlineDraft.trim() && rows.length > 0 && (
                        <Button size="sm" onClick={handleInlineAddSubmit} className="h-6 px-2 text-xs shrink-0">
                          Add
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Bottom Record Count & Summary Footer */}
      <div className="h-9 px-4 border-t border-border bg-card flex items-center justify-between gap-4 text-xs text-muted-foreground shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-mono tabular-nums font-medium text-foreground">
            {visibleCount} {visibleCount === 1 ? 'record' : 'records'}
            {visibleCount !== totalCount && (
              <span className="text-muted-foreground font-normal"> of {totalCount}</span>
            )}
          </span>
        </div>

        <div className="flex items-center gap-2 text-foreground shrink-0">
          {activeTable === 'initiatives' && (
            <>
              <Select
                size="sm"
                value={aggregationMode}
                onValueChange={setAggregationMode}
                options={AGGREGATION_OPTIONS}
                aria-label="Budget summary aggregation"
                className="h-6 px-2 text-[11px] font-medium bg-muted/50 border-border/80 w-auto"
                popupClassName="min-w-32"
              />
              <span className="text-muted-foreground">Budget:</span>
              <span className="font-mono tabular-nums font-semibold">
                {budgetAggregationText}
              </span>
            </>
          )}
          {activeTable === 'accounts' && (
            <>
              <Select
                size="sm"
                value={aggregationMode}
                onValueChange={setAggregationMode}
                options={AGGREGATION_OPTIONS}
                aria-label="ARR summary aggregation"
                className="h-6 px-2 text-[11px] font-medium bg-muted/50 border-border/80 w-auto"
                popupClassName="min-w-32"
              />
              <span className="text-muted-foreground">ARR:</span>
              <span className="font-mono tabular-nums font-semibold">
                {arrAggregationText}
              </span>
            </>
          )}
          {activeTable === 'milestones' && (
            <span className="font-mono tabular-nums">
              Completed: {completedMilestonesCount}/{visibleMilestones.length}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
