import React from 'react';
import { AlertCircle, Archive, CheckCircle2, Clock3, Rocket, TriangleAlert } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { cn } from '../../../../lib/cn';
import type { UserProfile } from '../../../../types/achilles';
import { UnassignedAvatar } from '../../UnassignedMark';
import type { ProjectHealth } from '../health';

export const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground transition-[border-color] duration-150 hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export const textareaClass =
  'min-h-[76px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground transition-[border-color] duration-150 hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

export const Field: React.FC<{
  label: React.ReactNode;
  htmlFor: string;
  hint?: React.ReactNode;
  error?: string;
  children: React.ReactNode;
  className?: string;
}> = ({ label, htmlFor, hint, error, children, className }) => (
  <div className={cn('space-y-1.5', className)}>
    <label htmlFor={htmlFor} className="block text-xs font-medium text-fg-2">
      {label}
    </label>
    {children}
    {hint && <p className="text-xs text-fg-3">{hint}</p>}
    {error && (
      <p role="alert" className="text-xs text-[var(--ce-text)] cal-tone-red">
        {error}
      </p>
    )}
  </div>
);

export const FormError: React.FC<{ children?: React.ReactNode }> = ({ children }) =>
  children ? (
    <p role="alert" className="rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs cal-tone-red text-[var(--ce-text)]">
      {children}
    </p>
  ) : null;

const TONE: Record<string, string> = {
  green: 'cal-tone-green',
  orange: 'cal-tone-orange',
  red: 'cal-tone-red',
  blue: 'cal-tone-blue',
  purple: 'cal-tone-purple',
  gray: 'cal-tone-gray',
  yellow: 'cal-tone-yellow',
};

export const Badge: React.FC<{
  children: React.ReactNode;
  tone?: keyof typeof TONE;
  className?: string;
}> = ({ children, tone = 'gray', className }) => (
  <span
    className={cn(
      TONE[tone],
      'inline-flex h-[22px] max-w-full items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      className
    )}
  >
    {children}
  </span>
);

const HEALTH_TONE: Record<ProjectHealth, keyof typeof TONE> = {
  Archived: 'gray',
  Accepted: 'green',
  'At risk': 'orange',
  Planning: 'gray',
  Complete: 'green',
  'Ready to launch': 'green',
  'On track': 'green',
};

export const HealthBadge: React.FC<{ health: ProjectHealth; className?: string }> = ({
  health,
  className,
}) => {
  const Icon =
    health === 'Archived'
      ? Archive
      : health === 'Accepted' || health === 'Complete' || health === 'On track'
        ? CheckCircle2
        : health === 'Ready to launch'
          ? Rocket
          : health === 'At risk'
            ? TriangleAlert
            : Clock3;
  return (
    <Badge tone={HEALTH_TONE[health]} className={cn('shrink-0', className)}>
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      {health}
    </Badge>
  );
};

export const ProgressBar: React.FC<{
  done: number;
  total: number;
  pct?: number;
  label?: string;
  className?: string;
}> = ({ done, total, pct, label, className }) => {
  const percent = total ? Math.round(((pct ?? done / total * 100) / 100) * 100) : 0;
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-brand-soft-2" aria-hidden="true">
        <span className="block h-full rounded-full bg-ok" style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
      </span>
      <span className="shrink-0 text-xs tabular-nums text-fg-2" aria-label={label ?? `${done} of ${total} done`}>
        {total ? `${done}/${total}` : 'Planning'}
      </span>
    </span>
  );
};

export const SectionHeading: React.FC<{ children: React.ReactNode; aside?: React.ReactNode; id?: string }> = ({
  children,
  aside,
  id,
}) => (
  <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
    <h2 id={id} className="text-sm font-semibold tracking-[-0.01em] text-foreground">
      {children}
    </h2>
    {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
  </div>
);

export const SurfaceSection: React.FC<{
  children: React.ReactNode;
  className?: string;
  'aria-labelledby'?: string;
}> = ({ children, className, ...rest }) => (
  <section className={cn('space-y-3 border-b border-border py-4 last:border-b-0', className)} {...rest}>
    {children}
  </section>
);

export const EmptyState: React.FC<{ children: React.ReactNode; action?: React.ReactNode }> = ({
  children,
  action,
}) => (
  <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border px-4 py-5 text-sm text-fg-2">
    <span>{children}</span>
    {action}
  </div>
);

export const AvatarName: React.FC<{ user?: UserProfile; fallback?: string; size?: 'xs' | 'sm' | 'md' }> = ({
  user,
  fallback = 'Unassigned',
  size = 'sm',
}) => (
  <span className="inline-flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
    {user ? <UserAvatar user={user} size={size} /> : <UnassignedAvatar size={size === 'md' ? 'sm' : size} srLabel={false} />}
    <span className="truncate">{user?.name ?? fallback}</span>
  </span>
);

export const InlineError: React.FC<{ children?: React.ReactNode; className?: string }> = ({
  children,
  className,
}) =>
  children ? (
    <p className={cn('inline-flex items-start gap-1.5 text-xs cal-tone-red text-[var(--ce-text)]', className)} role="alert">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  ) : null;

export const ReadOnlyNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-fg-2">{children}</p>
);

export const DialogShell: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
}> = ({ open, onOpenChange, title, description, children, className }) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent title={title} description={description} className={cn('max-w-xl', className)}>
      <div className="max-h-[75vh] overflow-y-auto p-5">{children}</div>
    </DialogContent>
  </Dialog>
);

export const ButtonRow: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => <div className={cn('flex flex-wrap items-center gap-2', className)}>{children}</div>;

export const PrimaryButton: React.FC<React.ComponentProps<typeof Button>> = (props) => (
  <Button size="sm" {...props} />
);

export const SecondaryButton: React.FC<React.ComponentProps<typeof Button>> = (props) => (
  <Button size="sm" variant="outline" {...props} />
);

/** A quiet action beside a heading or in a row. It reads as a link, so it does not look like a label. */
export const GhostButton: React.FC<React.ComponentProps<typeof Button>> = ({ className, ...props }) => (
  <Button size="sm" variant="ghost" className={cn('text-link hover:text-link', className)} {...props} />
);
