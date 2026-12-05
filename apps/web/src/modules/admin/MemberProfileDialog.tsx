import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import type { DepartmentResponse } from '../../api/clients/departments';
import type { DirectoryEntryResponse, PatchMemberProfileRequest } from '../../api/clients/contacts';
import { formatMutationError, isApiError } from '../../api/errors';
import { useSetUserManager } from '../../api/queries/useAdminUsers';
import { useDirectory, useUpdateMemberProfile } from '../../api/queries/useContacts';
import { useDepartments } from '../../api/queries/useDepartments';
import { mapFieldErrors } from '../../auth/authErrors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { DIALOG_CLASS, FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';
import { buildDepartmentRows } from './departmentTree';
import { buildProfilePatch, draftFromValues, validateProfileDraft, type ProfileDraft, type ProfileFieldErrors } from './memberProfile';
import { TimeZoneField } from './TimeZoneField';
import { WorkingHoursField } from './WorkingHoursField';

const SERVER_FIELDS = [
  '/departmentId',
  '/jobTitle',
  '/timeZone',
  '/workingHours/days',
  '/workingHours/start',
  '/workingHours/end',
  '/managerId',
] as const;

const DEACTIVATED_TEXT = 'This member was deactivated, so their profile cannot change.';

interface MemberProfileDialogProps {
  user: AdminUserResponse;
  /** Active non-guest members, for the manager picker. */
  managers: readonly AdminUserResponse[];
  onOpenChange: (open: boolean) => void;
}

/** Department, job title, time zone, working hours and manager. Sends only the keys that changed. */
export const MemberProfileDialog: React.FC<MemberProfileDialogProps> = ({ user, managers, onOpenChange }) => {
  const directoryQuery = useDirectory();
  const departmentsQuery = useDepartments();
  const updateProfile = useUpdateMemberProfile();
  const setManager = useSetUserManager();

  const entry: DirectoryEntryResponse | undefined = directoryQuery.data?.find((e) => e.id === user.id);
  const initialDraft = useMemo(() => draftFromValues(entry), [entry]);
  const loaded = directoryQuery.isSuccess;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={`${DIALOG_CLASS} max-h-[90vh]`} showCloseButton={false}>
        <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <DialogTitle>Profile: {user.displayName}</DialogTitle>
            <DialogDescription className="mt-0.5">{user.email}</DialogDescription>
          </div>
          <DialogClose />
        </div>

        {!loaded ? (
          <div className="p-5 text-xs text-muted-foreground">
            {directoryQuery.isError ? formatMutationError(directoryQuery.error) : 'Loading profile...'}
          </div>
        ) : (
          <ProfileForm
            key={user.id}
            user={user}
            initialDraft={initialDraft}
            departments={departmentsQuery.data ?? []}
            managers={managers}
            onOpenChange={onOpenChange}
            saveProfile={(userId, body) => updateProfile.mutateAsync({ userId, body })}
            saveManager={(userId, managerId) => setManager.mutateAsync({ userId, managerId })}
            busy={updateProfile.isPending || setManager.isPending}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};

interface ProfileFormProps {
  user: AdminUserResponse;
  initialDraft: ProfileDraft;
  departments: readonly DepartmentResponse[];
  managers: readonly AdminUserResponse[];
  onOpenChange: (open: boolean) => void;
  saveProfile: (userId: string, body: PatchMemberProfileRequest) => Promise<unknown>;
  saveManager: (userId: string, managerId: string | null) => Promise<unknown>;
  busy: boolean;
}

function ProfileForm({
  user,
  initialDraft,
  departments,
  managers,
  onOpenChange,
  saveProfile,
  saveManager,
  busy,
}: ProfileFormProps) {
  const [draft, setDraft] = useState<ProfileDraft>(initialDraft);
  const [managerId, setManagerId] = useState<string>(user.managerId ?? '');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const departmentOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: 'No department' },
      ...buildDepartmentRows(departments).map((row) => ({
        value: row.department.id,
        label: `${'  '.repeat(row.depth - 1)}${row.department.name}`,
      })),
    ],
    [departments]
  );

  const managerOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: 'No manager' },
      ...managers.filter((m) => m.id !== user.id).map((m) => ({ value: m.id, label: m.displayName })),
    ],
    [managers, user.id]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    const localErrors: ProfileFieldErrors = validateProfileDraft(draft);
    if (Object.keys(localErrors).length > 0) {
      setFieldErrors(localErrors);
      return;
    }
    setFieldErrors({});
    const body = buildProfilePatch(initialDraft, draft);
    const nextManager = managerId || null;
    const managerChanged = nextManager !== (user.managerId ?? null);
    if (Object.keys(body).length === 0 && !managerChanged) {
      onOpenChange(false);
      return;
    }
    try {
      if (Object.keys(body).length > 0) await saveProfile(user.id, body);
      if (managerChanged) await saveManager(user.id, nextManager);
      toast.success('Member profile updated');
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setFormError(DEACTIVATED_TEXT);
        return;
      }
      const mapped = isApiError(err) ? mapFieldErrors(err, SERVER_FIELDS) : {};
      if (Object.keys(mapped).length > 0) {
        setFieldErrors(mapped);
        return;
      }
      setFormError(formatMutationError(err));
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
      <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
        <div className="space-y-1.5">
          <span className={LABEL_CLASS}>Department</span>
          <Select
            value={draft.departmentId ?? ''}
            onValueChange={(v) => setDraft({ ...draft, departmentId: v || null })}
            options={departmentOptions}
            aria-label="Department"
            className="w-full"
          />
          {fieldErrors['/departmentId'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/departmentId']}</p>}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="profile-job-title" className={LABEL_CLASS}>
            Job title
          </label>
          <input
            id="profile-job-title"
            type="text"
            value={draft.jobTitle}
            maxLength={200}
            placeholder="e.g., Staff Engineer"
            aria-invalid={Boolean(fieldErrors['/jobTitle'])}
            onChange={(e) => setDraft({ ...draft, jobTitle: e.target.value })}
            className={INPUT_CLASS}
          />
          {fieldErrors['/jobTitle'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/jobTitle']}</p>}
        </div>

        <TimeZoneField
          value={draft.timeZone}
          onChange={(timeZone) => setDraft({ ...draft, timeZone })}
          error={fieldErrors['/timeZone']}
        />

        <WorkingHoursField
          value={draft.workingHours}
          onChange={(workingHours) => setDraft({ ...draft, workingHours })}
          errors={{
            days: fieldErrors['/workingHours/days'],
            start: fieldErrors['/workingHours/start'],
            end: fieldErrors['/workingHours/end'],
          }}
        />

        <div className="space-y-1.5">
          <span className={LABEL_CLASS}>Manager</span>
          <Select
            value={managerId}
            onValueChange={(next) => {
              setManagerId(next);
              setFieldErrors((current) => ({ ...current, '/managerId': undefined }));
            }}
            options={managerOptions}
            aria-label="Manager"
            className="w-full"
          />
          {fieldErrors['/managerId'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/managerId']}</p>}
          <p className="text-[11px] text-muted-foreground">
            The reporting line. Approvals route to the manager; the department head is set separately.
          </p>
        </div>

        {formError && (
          <p role="alert" className={FIELD_ERROR_CLASS}>
            {formError}
          </p>
        )}
      </div>

      <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit" variant="default" size="sm" disabled={busy}>
          Save profile
        </Button>
      </div>
    </form>
  );
}
