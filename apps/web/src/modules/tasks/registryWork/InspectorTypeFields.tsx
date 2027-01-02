import React from 'react';
import { DatePicker } from '../../../components/ui/date-picker';
import { formatTaskDueDate, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskItem } from '../../../types/achilles';
import { Prop, Section } from '../taskDetailParts';
import { propInputClass, propListClass } from '../workDetail/detailStyles';
import { PropertyPicker } from '../workDetail/PropertyPicker';
import { textareaClass } from './formStyles';
import type { CustomWorkType } from './types';
import { isBug, isContent, isProposal, kindOf, typeInfo } from './workflow';

const dayLabel = (iso: string) => formatTaskDueDate(iso);

export interface InspectorTypeFieldsProps {
  item: TaskItem;
  customTypes: CustomWorkType[];
  readOnly: boolean;
  patch: (patch: Partial<TaskItem>) => boolean;
}

/** The fields only some work types have: bug, content, proposal, and a custom type's own field. */
export const InspectorTypeFields: React.FC<InspectorTypeFieldsProps> = ({ item, customTypes, readOnly, patch }) => {
  const customField = typeInfo(kindOf(item), customTypes).custom?.field ?? null;
  const updateCustom = (key: string, value: string) => {
    const next = { ...(item.customFields ?? {}) };
    if (value.trim()) next[key] = value;
    else delete next[key];
    patch({ customFields: Object.keys(next).length ? next : undefined });
  };

  return (
    <>
    {isBug(item) && (
      <Section title="Bug fields">
        <dl className={propListClass}>
          <Prop label="Severity">
            <PropertyPicker
              label="Severity"
              value={item.customFields?.severity ?? '__none__'}
              disabled={readOnly}
              placeholder="Not set"
              onChange={(next) => updateCustom('severity', next === '__none__' ? '' : next)}
              options={[
                { value: '__none__', label: 'Not set' },
                ...['Minor', 'Major', 'Critical'].map((level) => ({ value: level, label: level })),
              ]}
            />
          </Prop>
          <Prop label="Environment">
            <input
              aria-label="Environment"
              value={item.environment ?? ''}
              disabled={readOnly}
              onChange={(event) => patch({ environment: event.target.value || undefined })}
              placeholder="Not set"
              className={propInputClass}
            />
          </Prop>
        </dl>
        <label className="mt-3 flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          <span>Steps to reproduce</span>
          <textarea
            aria-label="Steps to reproduce"
            value={item.stepsToReproduce ?? ''}
            disabled={readOnly}
            onChange={(event) => patch({ stepsToReproduce: event.target.value || undefined })}
            rows={3}
            className={textareaClass}
          />
        </label>
      </Section>
    )}

    {isContent(item) && (
      <Section title="Content fields">
        <dl className={propListClass}>
          <Prop label="Channel">
            <input
              aria-label="Channel"
              value={item.customFields?.channel ?? ''}
              disabled={readOnly}
              onChange={(event) => updateCustom('channel', event.target.value)}
              placeholder="Not set"
              className={propInputClass}
            />
          </Prop>
          <Prop label="Publish date">
            <DatePicker
              variant="property"
              nameWithValue
            formatLabel={dayLabel}
            todayIso={WORKSPACE_TODAY_ISO}
              aria-label="Publish date"
              value={item.publishDate ?? ''}
              disabled={readOnly}
              clearable
              placeholder="Not set"
              onValueChange={(next) => patch({ publishDate: next || undefined })}
              className="mx-0 px-1.5 max-md:h-11"
            />
          </Prop>
        </dl>
      </Section>
    )}

    {isProposal(item) && (
      <Section title="Proposal fields">
        <dl className={propListClass}>
          <Prop label="Account">
            <input
              aria-label="Account"
              value={item.customFields?.account ?? ''}
              disabled={readOnly}
              onChange={(event) => updateCustom('account', event.target.value)}
              placeholder="Not set"
              className={propInputClass}
            />
          </Prop>
          <Prop label="Seats">
            <input
              type="number"
              min={1}
              step={1}
              aria-label="Seats"
              value={item.customFields?.seats ?? ''}
              disabled={readOnly}
              onChange={(event) => updateCustom('seats', event.target.value)}
              placeholder="Not set"
              className={propInputClass}
            />
          </Prop>
        </dl>
      </Section>
    )}

    {customField && (
      <Section title={`${item.workType ?? 'Custom'} fields`}>
        <dl className={propListClass}>
          <Prop label={customField.label}>
            {customField.type === 'date' ? (
              <DatePicker
                variant="property"
                nameWithValue
            formatLabel={dayLabel}
            todayIso={WORKSPACE_TODAY_ISO}
                aria-label={customField.label}
                value={item.customFields?.[customField.label] ?? ''}
                disabled={readOnly}
                clearable
                placeholder="Not set"
                onValueChange={(next) => updateCustom(customField.label, next)}
                className="mx-0 px-1.5 max-md:h-11"
              />
            ) : (
            <input
              type={customField.type === 'number' ? 'number' : 'text'}
              aria-label={customField.label}
              value={item.customFields?.[customField.label] ?? ''}
              disabled={readOnly}
              onChange={(event) => updateCustom(customField.label, event.target.value)}
              placeholder="Not set"
              className={propInputClass}
            />
            )}
          </Prop>
        </dl>
      </Section>
    )}
    </>
  );
};
