import { useId, type ReactNode } from 'react';
import { Button } from '../../../../components/ui/button';
import { formatUserFacingError } from '../../../../api/errors';
import { cn } from '../../../../lib/cn';

export const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export const textareaClass =
  'min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export const selectClass =
  'h-9 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor: string;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('min-w-0 space-y-1.5', className)}>
      <label htmlFor={htmlFor} className="block text-xs font-medium text-fg-2">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-fg-3">{hint}</p>}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function FormError({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      {children}
    </p>
  );
}

export function ReadOnlyNote({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-fg-2">{children}</p>;
}

export function Loading({ children = 'Loading…' }: { children?: ReactNode }) {
  return <p role="status" className="py-2 text-sm text-fg-3">{children}</p>;
}

export function QueryError({
  label = 'Couldn’t load this section.',
  error,
  retry,
}: {
  label?: string;
  error: unknown;
  retry: () => unknown;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
      <span>{formatUserFacingError(error, label)}</span>
      <Button variant="outline" size="sm" onClick={() => void retry()}>Retry</Button>
    </div>
  );
}

export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-3 py-4 text-sm text-fg-2">
      <span>{children}</span>
      {action}
    </div>
  );
}

const TONES: Record<string, string> = {
  green: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  orange: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
  red: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300',
  gray: 'border-border bg-muted text-fg-2',
  blue: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
};

export function Badge({ tone = 'gray', children }: { tone?: keyof typeof TONES; children: ReactNode }) {
  return (
    <span className={cn('inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-xs font-medium', TONES[tone])}>
      {children}
    </span>
  );
}

export function ProgressBar({ done, total, label }: { done: number; total: number; label?: string }) {
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <span className="block h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
      </span>
      <span className="shrink-0 text-xs tabular-nums text-fg-2" aria-label={label}>
        {total > 0 ? `${done}/${total}` : 'Planning'}
      </span>
    </span>
  );
}

export function Section({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn('min-w-0 space-y-3 border-b border-border py-4 last:border-b-0', className)}>
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm font-semibold tracking-[-0.01em] text-foreground">{title}</h2>
        {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
      </div>
      {children}
    </section>
  );
}
