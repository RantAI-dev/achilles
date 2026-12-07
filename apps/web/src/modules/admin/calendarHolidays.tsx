import React, { useMemo, useState } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import type { HolidayResponse, PatchHolidayRequest } from '../../api/clients/calendar';
import { formatMutationError, isApiError } from '../../api/errors';
import { useCreateHoliday, useDeleteHoliday, usePatchHoliday } from '../../api/queries/useCalendar';
import { mapFieldErrors } from '../../auth/authErrors';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { formatShortDate } from '../../lib/schedule';
import { FIELD_ERROR_CLASS, INPUT_CLASS } from './adminFormStyles';

const HOLIDAY_KIND_OPTIONS: SelectOption<'public' | 'company'>[] = [
  { value: 'public', label: 'Public Holiday' },
  { value: 'company', label: 'Company Off' },
];

const HOLIDAY_FIELDS = ['/occursOn', '/name', '/kind'] as const;
const DUPLICATE_HOLIDAY_TEXT = 'There is already a holiday on that day.';

function formatHolidayDate(iso: string): string {
  return `${formatShortDate(iso)}, ${iso.slice(0, 4)}`;
}

interface HolidaysSectionProps {
  holidays: readonly HolidayResponse[];
  isLoading: boolean;
  canEdit: boolean;
  weekStartsOn: 0 | 1;
  workingDays: readonly number[];
}

export const HolidaysSection: React.FC<HolidaysSectionProps> = ({
  holidays,
  isLoading,
  canEdit,
  weekStartsOn,
  workingDays,
}) => {
  const createHoliday = useCreateHoliday();
  const patchHoliday = usePatchHoliday();
  const deleteHoliday = useDeleteHoliday();

  const [newDate, setNewDate] = useState('');
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<'public' | 'company'>('public');
  const [addError, setAddError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDate, setEditDate] = useState('');
  const [editName, setEditName] = useState('');
  const [editKind, setEditKind] = useState<'public' | 'company'>('public');
  const [editError, setEditError] = useState<string | null>(null);

  const sortedHolidays = useMemo(
    () => [...holidays].sort((a, b) => a.occursOn.localeCompare(b.occursOn) || a.id.localeCompare(b.id)),
    [holidays]
  );

  const holidayByDate = useMemo(() => {
    const map = new Map<string, { name: string; kind: 'public' | 'company' }>();
    for (const h of holidays) {
      map.set(h.occursOn, { name: h.name, kind: h.kind === 'public' ? 'public' : 'company' });
    }
    return map;
  }, [holidays]);

  const startEdit = (h: HolidayResponse) => {
    setEditingId(h.id);
    setEditDate(h.occursOn);
    setEditName(h.name);
    setEditKind(h.kind === 'public' ? 'public' : 'company');
    setEditError(null);
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !newDate || !newName.trim() || createHoliday.isPending) return;
    setAddError(null);
    try {
      await createHoliday.mutateAsync({ occursOn: newDate, name: newName.trim(), kind: newKind });
      setNewDate('');
      setNewName('');
      setNewKind('public');
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setAddError(DUPLICATE_HOLIDAY_TEXT);
        return;
      }
      if (isApiError(err, 'invalid_request') && err.fieldErrors.length > 0) {
        const mapped = mapFieldErrors(err, HOLIDAY_FIELDS);
        const first = Object.values(mapped)[0];
        setAddError(first ?? formatMutationError(err));
        return;
      }
      setAddError(formatMutationError(err));
    }
  };

  const handleSaveEdit = async (h: HolidayResponse) => {
    if (!canEdit || !editDate || !editName.trim() || patchHoliday.isPending) return;
    const body: PatchHolidayRequest = {};
    if (editDate !== h.occursOn) body.occursOn = editDate;
    if (editName.trim() !== h.name) body.name = editName.trim();
    if (editKind !== h.kind) body.kind = editKind;
    if (Object.keys(body).length === 0) {
      setEditingId(null);
      return;
    }
    setEditError(null);
    try {
      await patchHoliday.mutateAsync({ id: h.id, body });
      setEditingId(null);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setEditError(DUPLICATE_HOLIDAY_TEXT);
        return;
      }
      setEditError(formatMutationError(err));
    }
  };

  const handleDelete = async (id: string) => {
    if (!canEdit || deleteHoliday.isPending) return;
    setAddError(null);
    try {
      await deleteHoliday.mutateAsync(id);
      if (editingId === id) setEditingId(null);
    } catch (err) {
      setAddError(formatMutationError(err));
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Company &amp; public holidays</span>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {sortedHolidays.length} configured
        </span>
      </div>

      <div className="rounded-md border border-border divide-y divide-border">
        {isLoading ? (
          <p className="px-3 py-3 text-xs text-muted-foreground">Loading holidays...</p>
        ) : sortedHolidays.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground">
            No holidays yet.{canEdit ? ' Add one below.' : ''}
          </p>
        ) : (
          sortedHolidays.map((h) =>
            editingId === h.id ? (
              <div key={h.id} className="p-3 space-y-2 bg-muted/20">
                <div className="grid grid-cols-1 md:grid-cols-[9.5rem_minmax(0,1fr)_10.5rem_auto] gap-2 items-center">
                  <DatePicker
                    value={editDate}
                    onValueChange={setEditDate}
                    size="sm"
                    weekStartsOn={weekStartsOn}
                    workingDays={workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Edit holiday date"
                    className="w-full"
                  />
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    aria-label="Edit holiday name"
                    className={INPUT_CLASS}
                  />
                  <Select
                    value={editKind}
                    onValueChange={(v) => setEditKind(v === 'public' ? 'public' : 'company')}
                    options={HOLIDAY_KIND_OPTIONS}
                    aria-label="Edit holiday type"
                    className="w-full"
                  />
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={!editDate || !editName.trim() || patchHoliday.isPending}
                      onClick={() => handleSaveEdit(h)}
                    >
                      Save
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setEditingId(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
                {editError && <p role="alert" className={FIELD_ERROR_CLASS}>{editError}</p>}
              </div>
            ) : (
              <div key={h.id} className="flex items-center gap-3 px-3 py-2">
                <span className="w-36 shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatHolidayDate(h.occursOn)}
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
                {canEdit && (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="iconSm"
                      aria-label={`Edit ${h.name}`}
                      onClick={() => startEdit(h)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="iconSm"
                      aria-label={`Remove ${h.name}`}
                      disabled={deleteHoliday.isPending}
                      onClick={() => handleDelete(h.id)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )}
              </div>
            )
          )
        )}
      </div>

      {canEdit && (
        <form
          onSubmit={handleAdd}
          className="grid grid-cols-1 md:grid-cols-[9.5rem_minmax(0,1fr)_10.5rem_auto] gap-2 items-end pt-1"
        >
          <div className="space-y-1">
            <span className="text-[11px] text-muted-foreground block">Date</span>
            <DatePicker
              value={newDate}
              onValueChange={(d) => {
                setNewDate(d);
                setAddError(null);
              }}
              size="sm"
              weekStartsOn={weekStartsOn}
              workingDays={workingDays}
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
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                setAddError(null);
              }}
              placeholder="Holiday name"
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <span className="text-[11px] text-muted-foreground block">Type</span>
            <Select
              value={newKind}
              onValueChange={(v) => setNewKind(v === 'public' ? 'public' : 'company')}
              options={HOLIDAY_KIND_OPTIONS}
              aria-label="Holiday type"
              className="w-full"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={!newDate || !newName.trim() || createHoliday.isPending}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Holiday
          </Button>
        </form>
      )}
      {addError && <p role="alert" className={FIELD_ERROR_CLASS}>{addError}</p>}
    </div>
  );
};
