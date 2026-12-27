import React, { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useDepartments, useUpdateDepartment } from '../../api/queries/useDepartments';
import { useUpdateTeam } from '../../api/queries/useTeams';
import { useUpdateUserGroup, useUserGroups } from '../../api/queries/useUserGroups';
import { AppearancePicker } from '../../components/appearance/AppearancePicker';
import { EntityTile, type EntityVisual, pickedVisual } from '../../components/appearance/EntityIcon';
import { type Appearance, appearanceChanges } from '../../lib/appearance';
import { canDeleteOrCreateTeam } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { teamVisual } from '../tasks/workTeams/teamVisual';
import type { PeopleScope } from './contactPeople';
import { DEPARTMENT_VISUAL, GROUP_VISUAL } from './scopeVisuals';

type Named = Exclude<PeopleScope, { kind: 'everyone' }>;

interface EditorProps {
  scope: Named;
  auto: EntityVisual;
  saved: Appearance;
}

const isEmpty = (changes: Appearance) => Object.keys(changes).length === 0;

/** `draft` without the parts that hold the same choice as `done`; the same object when nothing goes. */
function without(draft: Appearance, done: Appearance): Appearance {
  const kept: Appearance = { ...draft };
  for (const key of ['icon', 'color'] as const) {
    if (key in draft && key in done && (draft[key] ?? null) === (done[key] ?? null)) delete kept[key];
  }
  return Object.keys(kept).length === Object.keys(draft).length ? draft : kept;
}

/** Shows a choice at once and saves it behind; a refused one goes back to what is stored, unless a newer one replaced it. */
const LivePicker: React.FC<EditorProps & { save: (changes: Appearance) => Promise<unknown> }> = ({ scope, auto, saved, save }) => {
  const [draft, setDraft] = useState<Appearance>({});
  const shown = { ...saved, ...draft };
  const { icon = null, color = null } = saved;
  // One request at a time, so the last choice made is the one that stays.
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    setDraft((current) => without(current, { icon, color }));
  }, [draft, icon, color]);

  const change = (next: Required<Appearance>) => {
    const changes = appearanceChanges(next, shown);
    if (isEmpty(changes)) return;
    setDraft((current) => ({ ...current, ...changes }));
    queue.current = queue.current
      .then(() => save(changes))
      .catch((err) => {
        setDraft((current) => without(current, changes));
        toast.error(`The icon of ${scope.name} was not saved`, { description: formatMutationError(err) });
      });
  };

  return <AppearancePicker label={`Change the icon of ${scope.name}`} auto={auto} value={shown} onChange={change} quiet tileClassName="h-8 w-8" />;
};

const TeamEditor: React.FC<EditorProps> = (props) => {
  const { mutateAsync } = useUpdateTeam();
  return <LivePicker {...props} save={(patch) => mutateAsync({ teamId: props.scope.id, patch })} />;
};

const DepartmentEditor: React.FC<EditorProps> = (props) => {
  const { mutateAsync } = useUpdateDepartment();
  return <LivePicker {...props} save={(body) => mutateAsync({ id: props.scope.id, body })} />;
};

const GroupEditor: React.FC<EditorProps> = (props) => {
  const { mutateAsync } = useUpdateUserGroup();
  return <LivePicker {...props} save={(body) => mutateAsync({ id: props.scope.id, body })} />;
};

const KINDS = {
  team: { Editor: TeamEditor, access: 'admin.teams' },
  department: { Editor: DepartmentEditor, access: 'admin.departments' },
  group: { Editor: GroupEditor, access: 'admin.groups' },
} as const;

/**
 * The icon before the name of a team, a department or a group. The people who may edit it (owners and
 * admins, as on the server) change it right here; everyone else only sees it.
 */
export const ScopeIcon: React.FC<{ scope: Named }> = ({ scope }) => {
  const { currentUser, teams } = useAchilles();
  const { canAccess } = useAccess();
  const { data: departments = [] } = useDepartments({ enabled: scope.kind === 'department' });
  const { data: groups = [] } = useUserGroups({ enabled: scope.kind === 'group' });
  const rows: readonly (Appearance & { id: string })[] = scope.kind === 'team' ? teams : scope.kind === 'department' ? departments : groups;
  const saved = rows.find((row) => row.id === scope.id) ?? {};
  const auto = scope.kind === 'team' ? teamVisual(scope.name) : scope.kind === 'department' ? DEPARTMENT_VISUAL : GROUP_VISUAL;
  const { Editor, access } = KINDS[scope.kind];

  if (!canDeleteOrCreateTeam(currentUser) || !canAccess(access)) {
    return <EntityTile visual={pickedVisual(auto, saved)} className="h-8 w-8" />;
  }
  return <Editor key={scope.id} scope={scope} auto={auto} saved={saved} />;
};
