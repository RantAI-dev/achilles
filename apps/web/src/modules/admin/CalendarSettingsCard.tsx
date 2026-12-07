import React, { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { formatMutationError, isApiError } from '../../api/errors';
import { useCalendarSettings, useHolidays, usePatchCalendarSettings } from '../../api/queries/useCalendar';
import { mapFieldErrors } from '../../auth/authErrors';
import { Button } from '../../components/ui/button';
import { Select } from '../../components/ui/select';
import { formatWorkingDaysLabel } from '../../lib/schedule';
import { FIELD_ERROR_CLASS, LABEL_CLASS } from './adminFormStyles';
import { HolidaysSection } from './calendarHolidays';
import {
  buildSettingsPatch,
  draftFromSettings,
  ISO_WEEKDAYS,
  isoDaysToJsDays,
  SETTINGS_FIELDS,
  WEEK_START_OPTIONS,
  type SettingsDraft,
  type SettingsFieldErrors,
} from './calendarSettings';
import { TimeOfDayField } from './TimeOfDayField';
import { TimeZoneField } from './TimeZoneField';

export interface CalendarSettingsCardProps {
  organizationName: string;
  canEdit: boolean;
}

export const CalendarSettingsCard: React.FC<CalendarSettingsCardProps> = ({
  organizationName,
  canEdit,
}) => {
  const settingsQuery = useCalendarSettings();
  const holidaysQuery = useHolidays();
  const patchSettings = usePatchCalendarSettings();

  const settings = settingsQuery.data;
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [fieldErrors, setFieldErrors] = useState<SettingsFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setDraft(draftFromSettings(settings));
      setFieldErrors({});
      setFormError(null);
    }
  }, [settings]);

  const activeDraft = draft ?? (settings ? draftFromSettings(settings) : null);
  const patch = settings && activeDraft ? buildSettingsPatch(settings, activeDraft) : {};
  const isDirty = Object.keys(patch).length > 0;

  const toggleWorkingDay = (day: number) => {
    if (!canEdit || !activeDraft) return;
    const isActive = activeDraft.workingDays.includes(day);
    if (isActive && activeDraft.workingDays.length === 1) return;
    const next = isActive
      ? activeDraft.workingDays.filter((d) => d !== day)
      : [...activeDraft.workingDays, day].sort((a, b) => a - b);
    setDraft({ ...activeDraft, workingDays: next });
    setFieldErrors((prev) => ({ ...prev, '/workingHours/days': undefined }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !settings || !activeDraft || !isDirty || patchSettings.isPending) return;
    setFieldErrors({});
    setFormError(null);
    try {
      await patchSettings.mutateAsync(patch);
      toast.success('Calendar settings saved');
    } catch (err) {
      if (isApiError(err, 'invalid_request') && err.fieldErrors.length > 0) {
        const mapped = mapFieldErrors(err, SETTINGS_FIELDS);
        if (Object.keys(mapped).length > 0) {
          setFieldErrors(mapped);
          return;
        }
      }
      setFormError(formatMutationError(err));
    }
  };

  const jsWorkingDays = activeDraft ? isoDaysToJsDays(activeDraft.workingDays) : [1, 2, 3, 4, 5];
  const jsWeekStartsOn: 0 | 1 = activeDraft?.weekStartsOn === 'sunday' ? 0 : 1;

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
        {settingsQuery.isLoading && !activeDraft ? (
          <p className="text-xs text-muted-foreground">Loading calendar settings...</p>
        ) : settingsQuery.isError && !activeDraft ? (
          <p role="alert" className={FIELD_ERROR_CLASS}>
            {formatMutationError(settingsQuery.error)}
          </p>
        ) : activeDraft ? (
          <form onSubmit={handleSave} className="space-y-4">
            <div className="space-y-2">
              <span className={LABEL_CLASS}>Working days</span>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Working days">
                {ISO_WEEKDAYS.map(({ day, label }) => {
                  const active = activeDraft.workingDays.includes(day);
                  const locked = active && activeDraft.workingDays.length === 1;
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
              {fieldErrors['/workingHours/days'] && (
                <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/workingHours/days']}</p>
              )}
              <p className="text-[11px] text-muted-foreground">
                {formatWorkingDaysLabel(jsWorkingDays)}. At least one working day stays selected.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-start">
              <div className="space-y-1.5">
                <label htmlFor="calendar-work-start" className={LABEL_CLASS}>
                  Work start
                </label>
                <TimeOfDayField
                  id="calendar-work-start"
                  value={activeDraft.start}
                  onChange={(start) => {
                    setDraft({ ...activeDraft, start });
                    setFieldErrors((prev) => ({ ...prev, '/workingHours/start': undefined }));
                  }}
                  invalid={Boolean(fieldErrors['/workingHours/start'])}
                  disabled={!canEdit}
                />
                {fieldErrors['/workingHours/start'] && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/workingHours/start']}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="calendar-work-end" className={LABEL_CLASS}>
                  Work end
                </label>
                <TimeOfDayField
                  id="calendar-work-end"
                  value={activeDraft.end}
                  onChange={(end) => {
                    setDraft({ ...activeDraft, end });
                    setFieldErrors((prev) => ({ ...prev, '/workingHours/end': undefined }));
                  }}
                  invalid={Boolean(fieldErrors['/workingHours/end'])}
                  allowMidnight
                  disabled={!canEdit}
                />
                {fieldErrors['/workingHours/end'] && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/workingHours/end']}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <span className={LABEL_CLASS}>Week starts on</span>
                <Select
                  value={activeDraft.weekStartsOn}
                  onValueChange={(v) => {
                    setDraft({ ...activeDraft, weekStartsOn: v === 'sunday' ? 'sunday' : 'monday' });
                    setFieldErrors((prev) => ({ ...prev, '/weekStartsOn': undefined }));
                  }}
                  options={WEEK_START_OPTIONS}
                  disabled={!canEdit}
                  aria-label="Week starts on"
                  className="w-full"
                />
                {fieldErrors['/weekStartsOn'] && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/weekStartsOn']}</p>
                )}
              </div>

              <TimeZoneField
                label="Default time zone"
                value={activeDraft.defaultTimeZone}
                onChange={(zone) => {
                  if (!zone) return;
                  setDraft({ ...activeDraft, defaultTimeZone: zone });
                  setFieldErrors((prev) => ({ ...prev, '/defaultTimeZone': undefined }));
                }}
                error={fieldErrors['/defaultTimeZone']}
                disabled={!canEdit}
                allowNone={false}
              />
            </div>

            {formError && <p role="alert" className={FIELD_ERROR_CLASS}>{formError}</p>}

            {canEdit && (
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={!isDirty || patchSettings.isPending}>
                  {patchSettings.isPending ? 'Saving...' : 'Save settings'}
                </Button>
              </div>
            )}
          </form>
        ) : null}

        <HolidaysSection
          holidays={holidaysQuery.data ?? []}
          isLoading={holidaysQuery.isLoading}
          canEdit={canEdit}
          weekStartsOn={jsWeekStartsOn}
          workingDays={jsWorkingDays}
        />
      </div>
    </section>
  );
};
