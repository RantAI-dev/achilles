import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { useAchilles } from '../../../store/AchillesContext';
import { inputClass, labelClass } from './formStyles';
import { useWorkPrefs } from './useWorkPrefs';
import type { CustomFieldType } from './types';
import { DEFAULT_STAGES, customTypeError } from './workflow';

export interface CustomTypeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const CustomTypeDialog: React.FC<CustomTypeDialogProps> = ({ open, onOpenChange }) => {
  const { state, store } = useWorkPrefs();
  const { showToast } = useAchilles();
  const [name, setName] = useState('');
  const [fieldLabel, setFieldLabel] = useState('');
  const [fieldType, setFieldType] = useState<CustomFieldType>('text');
  const [stages, setStages] = useState<[string, string, string, string]>([...DEFAULT_STAGES]);
  const [error, setError] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setFieldLabel('');
    setFieldType('text');
    setStages([...DEFAULT_STAGES]);
    setError('');
  }, [open]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const problem = customTypeError(name, stages, state.customTypes);
    if (problem) {
      setError(problem);
      return;
    }
    const cleanLabel = fieldLabel.trim();
    if (cleanLabel.length > 48) {
      setError('Use a field label of up to 48 characters.');
      return;
    }
    const next = {
      name: name.trim(),
      field: cleanLabel ? { label: cleanLabel, type: fieldType } : null,
      stages: stages.map((stage) => stage.trim()) as [string, string, string, string],
    };
    store.patch({ customTypes: [...state.customTypes, next] });
    showToast('Work type added', `${next.name} is available when creating and editing work.`, 'success');
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New work type"
        description="Adds a type with one required field and four workflow stages."
        initialFocus={nameInputRef}
        className="max-w-lg p-0 overflow-hidden"
      >
        <form onSubmit={submit} className="flex max-h-[80vh] flex-col">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
            <label className={labelClass}>
              <span>Type name</span>
              <input
                ref={nameInputRef}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Partnership"
                className={inputClass}
              />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                <span>Required field</span>
                <input
                  value={fieldLabel}
                  onChange={(event) => setFieldLabel(event.target.value)}
                  placeholder="e.g. Seats"
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                <span>Field type</span>
                <select
                  value={fieldType}
                  onChange={(event) => setFieldType(event.target.value as CustomFieldType)}
                  className={inputClass}
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="date">Date</option>
                </select>
              </label>
            </div>
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-muted-foreground">Workflow</legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {DEFAULT_STAGES.map((label, index) => (
                  <label key={label} className={labelClass}>
                    <span>{label}</span>
                    <input
                      value={stages[index]}
                      onChange={(event) =>
                        setStages((prev) => {
                          const next = [...prev] as [string, string, string, string];
                          next[index] = event.target.value;
                          return next;
                        })
                      }
                      placeholder="Stage name"
                      className={inputClass}
                    />
                  </label>
                ))}
              </div>
              <p className="text-xs leading-relaxed text-fg-3">
                Stages map to the shared To do, In progress, In review and Done categories.
              </p>
            </fieldset>
            {error && (
              <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit">Add work type</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
