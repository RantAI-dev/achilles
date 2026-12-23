import React, { useId } from 'react';
import { Info } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Select } from '../../../../components/ui/select';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { cn } from '../../../../lib/cn';
import type { TaskIssueType, TaskStatus, UserProfile } from '../../../../types/achilles';
import type { FeatureStage, Priority } from '../model/types';
import { formatDate } from '../model/util';

export { formatDate };

export type Tone = 'gray' | 'blue' | 'green' | 'orange' | 'purple' | 'red' | 'yellow';

const TONE_CLASS: Record<Tone, string> = {
  gray: 'cal-tone-gray',
  blue: 'cal-tone-blue',
  green: 'cal-tone-green',
  orange: 'cal-tone-orange',
  purple: 'cal-tone-purple',
  red: 'cal-tone-red',
  yellow: 'cal-tone-yellow',
};

export const Badge: React.FC<{
  tone?: Tone;
  children: React.ReactNode;
  className?: string;
}> = ({ tone = 'gray', children, className }) => (
  <span
    className={cn(
      TONE_CLASS[tone],
      'inline-flex h-[22px] max-w-full items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      className
    )}
  >
    <span className="truncate">{children}</span>
  </span>
);

export const STAGE_TONE: Record<FeatureStage, Tone> = {
  Planned: 'purple',
  Beta: 'blue',
  Live: 'green',
  Deprecated: 'orange',
  Retired: 'gray',
};

export const PRIORITY_TONE: Record<Priority, Tone> = {
  Low: 'gray',
  Medium: 'blue',
  High: 'orange',
  Urgent: 'red',
};

export const StageBadge: React.FC<{ stage: FeatureStage }> = ({ stage }) => (
  <Badge tone={STAGE_TONE[stage]}>{stage}</Badge>
);

export const ISSUE_TYPE_LABEL: Record<TaskIssueType, string> = {
  epic: 'Epic',
  story: 'Story',
  task: 'Task',
  bug: 'Bug',
};

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  triage: 'Triage',
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  declined: 'Declined',
};

export const TASK_STATUS_TONE: Record<TaskStatus, Tone> = {
  triage: 'red',
  backlog: 'gray',
  todo: 'gray',
  in_progress: 'blue',
  in_review: 'purple',
  done: 'green',
  declined: 'red',
};

/** A titled part of a page. Flat, with a rule below, so lists inside it are not boxes in a box. */
export const Card: React.FC<{
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ title, aside, children, className }) => (
  <section className={cn('min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0', className)}>
    <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
      <h2 className="min-w-0 text-sm font-semibold tracking-[-0.01em] text-foreground">{title}</h2>
      {aside && <div className="flex shrink-0 flex-wrap items-center gap-1">{aside}</div>}
    </div>
    {children}
  </section>
);

export const KeyValue: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-b border-border/80 py-2 last:border-b-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="min-w-0 max-w-[70%] text-right text-[13px] text-foreground">{children}</dd>
  </div>
);

export const EmptyState: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-10 text-center">
    <p className="text-[13px] font-medium text-foreground">{title}</p>
    {description && <p className="max-w-md text-xs text-muted-foreground">{description}</p>}
    {action && <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div>}
  </div>
);

export const ReadOnlyNotice: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <div
    role="status"
    className="flex min-w-0 items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
  >
    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <p className="min-w-0">
      {children ?? 'View only. Ask a product manager to make changes to this product.'}
    </p>
  </div>
);

export const ErrorText: React.FC<{ children?: React.ReactNode }> = ({ children }) =>
  children ? (
    <p role="alert" className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
      {children}
    </p>
  ) : null;

export const TextField: React.FC<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'date' | 'number' | 'search';
  placeholder?: string;
  disabled?: boolean;
  textarea?: boolean;
  hint?: string;
  min?: number;
  max?: number;
  step?: string;
  required?: boolean;
}> = ({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  disabled,
  textarea,
  hint,
  min,
  max,
  step,
  required,
}) => {
  const id = useId();
  const common = 'w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-60';
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-fg-2">
        {label}
      </label>
      {textarea ? (
        <textarea
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          required={required}
          rows={3}
          className={cn(common, 'resize-y')}
        />
      ) : (
        <input
          id={id}
          type={type}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          required={required}
          min={min}
          max={max}
          step={step}
          className={common}
        />
      )}
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
};

export const SelectField: React.FC<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
  hint?: string;
  /** For filter rows, where the first option already says what the field is. */
  hideLabel?: boolean;
}> = ({ label, value, onChange, options, disabled, hint, hideLabel }) => {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className={hideLabel ? 'sr-only' : 'block text-xs font-medium text-fg-2'}>
        {label}
      </label>
      <div className="flex">
        <Select
          id={id}
          aria-label={label}
          value={value}
          onValueChange={onChange}
          options={options}
          disabled={disabled}
          className="w-full"
        />
      </div>
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
};

export const CheckField: React.FC<{
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  hint?: string;
}> = ({ label, checked, onCheckedChange, disabled, hint }) => {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className="mt-0.5"
      />
      <div className="min-w-0">
        <label htmlFor={id} className={cn('text-[13px] text-foreground', disabled ? 'opacity-60' : 'cursor-pointer')}>
          {label}
        </label>
        {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
      </div>
    </div>
  );
};

export const PersonLabel: React.FC<{ user?: UserProfile; className?: string }> = ({
  user,
  className,
}) => {
  if (!user) return <span className="text-muted-foreground">Unassigned</span>;
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      <UserAvatar user={user} size="xs" />
      <span className="truncate">{user.name}</span>
    </span>
  );
};

export const DialogFooter: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
    {children}
  </div>
);

export const InlineLinkButton: React.FC<{
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}> = ({ children, onClick, disabled, title }) => (
  <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onClick} disabled={disabled} title={title}>
    {children}
  </Button>
);
