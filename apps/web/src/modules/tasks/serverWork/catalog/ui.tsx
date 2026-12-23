import React from 'react';
import { AlertCircle, CircleSlash, Loader2, Lock, RefreshCw } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { formatUserFacingError, isApiError, isRefused } from '../../../../api/errors';
import { cn } from '../../../../lib/cn';

export const inputClass =
  'h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60 max-md:h-11';

export const selectClass = `${inputClass} pr-8`;

export const textareaClass =
  'min-h-[76px] w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60';

export const checkboxClass = 'h-4 w-4 shrink-0 accent-primary';

export const dialogContentClass = 'max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col';

export const Field: React.FC<{
  label: React.ReactNode;
  htmlFor: string;
  hint?: React.ReactNode;
  error?: string;
  className?: string;
  children: React.ReactNode;
}> = ({ label, htmlFor, hint, error, className, children }) => (
  <div className={cn('min-w-0 space-y-1.5', className)}>
    <label htmlFor={htmlFor} className="block text-xs font-medium text-fg-2">
      {label}
    </label>
    {children}
    {hint && <p className="text-xs text-fg-3">{hint}</p>}
    {error && (
      <p role="alert" className="text-xs font-medium text-destructive">
        {error}
      </p>
    )}
  </div>
);

export const InlineAlert: React.FC<{ children?: React.ReactNode }> = ({ children }) =>
  children ? (
    <p
      role="alert"
      className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive"
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  ) : null;

export const StatusNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="status" aria-live="polite" className="text-xs text-fg-2">
    {children}
  </p>
);

export const ReadOnlyNotice: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <p
    role="status"
    className="flex items-start gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2"
  >
    <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <span className="min-w-0">
      {children ?? 'View only. Ask a product manager to make changes to this product.'}
    </span>
  </p>
);

export const LoadingState: React.FC<{ label?: string; className?: string }> = ({
  label = 'Loading…',
  className,
}) => (
  <div role="status" aria-live="polite" aria-busy="true" className={cn('flex flex-col gap-2 py-4', className)}>
    <span className="flex items-center gap-2 text-xs text-fg-2">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      {label}
    </span>
    <span className="h-9 w-full animate-pulse rounded-md bg-muted/60" aria-hidden="true" />
    <span className="h-9 w-5/6 animate-pulse rounded-md bg-muted/50" aria-hidden="true" />
  </div>
);

export const ErrorState: React.FC<{
  error?: unknown;
  message?: string;
  fallback?: string;
  onRetry?: () => void;
  className?: string;
}> = ({ error, message, fallback = 'Couldn’t load this section.', onRetry, className }) => {
  const denied = isRefused(error) || (isApiError(error) && error.status === 403);
  const text = message ?? (denied
    ? 'This content is unavailable or you no longer have access.'
    : error !== undefined
      ? formatUserFacingError(error, fallback)
      : fallback);
  return (
    <div
      role={denied ? 'status' : 'alert'}
      className={cn(
        'flex flex-col items-start gap-2 rounded-lg border border-border bg-card px-3 py-4 text-sm text-fg-2',
        className,
      )}
    >
      <span className="flex items-start gap-2">
        {denied ? (
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
        ) : (
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
        )}
        <span className="min-w-0">{text}</span>
      </span>
      {onRetry && !denied && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Retry
        </Button>
      )}
    </div>
  );
};

export const EmptyState: React.FC<{
  children: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}> = ({ children, action, className }) => (
  <div
    className={cn(
      'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-fg-2',
      className,
    )}
  >
    <CircleSlash className="h-5 w-5" aria-hidden="true" />
    <p className="max-w-md">{children}</p>
    {action}
  </div>
);

export type Tone = 'gray' | 'blue' | 'green' | 'orange' | 'red' | 'purple';

const TONE_CLASS: Record<Tone, string> = {
  gray: 'bg-muted text-fg-2',
  blue: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  green: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  orange: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  red: 'bg-red-500/15 text-red-700 dark:text-red-300',
  purple: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
};

export const Badge: React.FC<{ tone?: Tone; children: React.ReactNode }> = ({
  tone = 'gray',
  children,
}) => (
  <span
    className={cn(
      'inline-flex max-w-full items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4',
      TONE_CLASS[tone],
    )}
  >
    <span className="truncate">{children}</span>
  </span>
);

export const KeyValue: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-b border-border/80 py-2 last:border-b-0">
    <dt className="text-xs text-fg-3">{label}</dt>
    <dd className="min-w-0 max-w-[70%] text-right text-[13px] text-foreground">{children}</dd>
  </div>
);

export const Section: React.FC<{
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ title, aside, children, className }) => (
  <section className={cn('min-w-0 space-y-3 border-b border-border py-4 last:border-b-0', className)}>
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold tracking-[-0.01em] text-foreground">{title}</h2>
      {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
    </div>
    {children}
  </section>
);

export const STAGE_TONE: Record<string, Tone> = {
  planned: 'purple',
  beta: 'blue',
  live: 'green',
  deprecated: 'orange',
  retired: 'gray',
};

export const CATEGORY_TONE: Record<string, Tone> = {
  in_progress: 'blue',
  in_review: 'orange',
  done: 'green',
};

export const PRIORITY_TONE: Record<string, Tone> = {
  low: 'gray',
  medium: 'blue',
  high: 'orange',
  urgent: 'red',
};

export const STAGE_LABEL: Record<string, string> = {
  planned: 'Planned',
  beta: 'Beta',
  live: 'Live',
  deprecated: 'Deprecated',
  retired: 'Retired',
};

export const PRIORITY_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent',
};

export const HORIZON_LABEL: Record<string, string> = {
  now: 'Now',
  next: 'Next',
  later: 'Later',
};

export function formatOn(value: string | null | undefined): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function CheckboxRow({
  id,
  checked,
  onChange,
  disabled,
  children,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label
      htmlFor={id}
      className="flex min-h-9 cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className={cn(checkboxClass, 'mt-0.5')}
      />
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}
