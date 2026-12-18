import React from 'react';
import { AlertCircle, CircleSlash, Loader2, Lock, RefreshCw } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { isApiError } from '../../../../api/errors';
import { cn } from '../../../../lib/cn';

export const inputClass =
  'h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 transition-[border-color] duration-150 hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60 max-md:h-11';

export const selectClass = `${inputClass} pr-8`;

export const textareaClass =
  'min-h-[76px] w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 transition-[border-color] duration-150 hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60';

export const checkboxClass = 'h-4 w-4 shrink-0 accent-primary';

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

export const InlineAlert: React.FC<{ children?: React.ReactNode; className?: string }> = ({
  children,
  className,
}) =>
  children ? (
    <p
      role="alert"
      className={cn(
        'flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive',
        className,
      )}
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  ) : null;

export const StatusNote: React.FC<{ children: React.ReactNode; busy?: boolean }> = ({
  children,
  busy,
}) => (
  <p role="status" aria-live="polite" className="flex items-center gap-1.5 text-xs text-fg-2">
    {busy && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />}
    <span className="min-w-0">{children}</span>
  </p>
);

export const LoadingState: React.FC<{ label?: string; className?: string }> = ({
  label = 'Loading…',
  className,
}) => (
  <div
    role="status"
    aria-live="polite"
    aria-busy="true"
    className={cn('flex flex-col gap-2 py-6', className)}
  >
    <span className="flex items-center gap-2 text-xs text-fg-2">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
      {label}
    </span>
    <span className="h-9 w-full animate-pulse rounded-md bg-muted/60" aria-hidden="true" />
    <span className="h-9 w-5/6 animate-pulse rounded-md bg-muted/50" aria-hidden="true" />
    <span className="h-9 w-2/3 animate-pulse rounded-md bg-muted/40" aria-hidden="true" />
  </div>
);

export const ErrorState: React.FC<{
  message: string;
  onRetry?: () => void;
  denied?: boolean;
  className?: string;
}> = ({ message, onRetry, denied, className }) => (
  <div
    role={denied ? 'status' : 'alert'}
    className={cn(
      'flex flex-col items-center justify-center gap-3 rounded-lg border border-border bg-card px-4 py-10 text-center',
      className,
    )}
  >
    {denied ? (
      <Lock className="h-5 w-5 text-fg-3" aria-hidden="true" />
    ) : (
      <AlertCircle className="h-5 w-5 text-destructive" aria-hidden="true" />
    )}
    <p className="max-w-md text-sm text-fg-2">{message}</p>
    {onRetry && !denied && (
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        Retry
      </Button>
    )}
  </div>
);

export const EmptyState: React.FC<{
  children: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}> = ({ children, action, className }) => (
  <div
    className={cn(
      'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-fg-3',
      className,
    )}
  >
    <CircleSlash className="h-5 w-5" aria-hidden="true" />
    <p className="max-w-md">{children}</p>
    {action}
  </div>
);

export const Badge: React.FC<{
  children: React.ReactNode;
  tone?: 'gray' | 'blue' | 'green' | 'orange' | 'red' | 'purple';
  className?: string;
}> = ({ children, tone = 'gray', className }) => {
  const toneClass =
    tone === 'blue'
      ? 'cal-tone-blue bg-[var(--ce-bg)] text-[var(--ce-text)]'
      : tone === 'green'
        ? 'cal-tone-green bg-[var(--ce-bg)] text-[var(--ce-text)]'
        : tone === 'orange'
          ? 'cal-tone-orange bg-[var(--ce-bg)] text-[var(--ce-text)]'
          : tone === 'red'
            ? 'cal-tone-red bg-[var(--ce-bg)] text-[var(--ce-text)]'
            : tone === 'purple'
              ? 'cal-tone-purple bg-[var(--ce-bg)] text-[var(--ce-text)]'
              : 'cal-tone-gray bg-[var(--ce-bg)] text-[var(--ce-text)]';
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4',
        toneClass,
        className,
      )}
    >
      <span className="truncate">{children}</span>
    </span>
  );
};

export function isConflictError(error: unknown) {
  return isApiError(error, 'conflict');
}

export const dialogContentClass = 'max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col';
