import React from 'react';
import {
  CircleAlert,
  FileText,
  Inbox,
  KeyRound,
  Lightbulb,
  RefreshCw,
  ShoppingBag,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import type { WorkRequest } from '../../../api/clients/work/delivery';
import { cn } from '../../../lib/cn';
import { Button } from '../../../components/ui/button';
import { metaForServiceId, requestBadges, type ServiceKey } from './model';
import type { ActorInfo } from './permissions';

export const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 disabled:opacity-60 max-sm:min-h-11';

export const textareaClass =
  'w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 disabled:opacity-60';

export const labelClass = 'block text-xs font-medium text-foreground';

const SERVICE_ICONS: Record<ServiceKey, { Icon: LucideIcon; tone: string }> = {
  work: { Icon: Inbox, tone: 'cal-tone-blue' },
  purchase: { Icon: ShoppingBag, tone: 'cal-tone-purple' },
  leave: { Icon: Sun, tone: 'cal-tone-orange' },
  access: { Icon: KeyRound, tone: 'cal-tone-blue' },
  feedback: { Icon: Lightbulb, tone: 'cal-tone-yellow' },
  other: { Icon: FileText, tone: 'cal-tone-gray' },
};

export function ServiceIcon({
  serviceId,
  size = 'md',
  className,
}: {
  serviceId: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const key = metaForServiceId(serviceId).id;
  const { Icon, tone } = SERVICE_ICONS[key];
  const dims = size === 'sm'
    ? 'h-6 w-6 rounded-md [&>svg]:h-3.5 [&>svg]:w-3.5'
    : size === 'lg'
      ? 'h-10 w-10 rounded-xl [&>svg]:h-5 [&>svg]:w-5'
      : 'h-8 w-8 rounded-lg [&>svg]:h-4 [&>svg]:w-4';
  return (
    <span
      className={cn(tone, 'inline-flex shrink-0 items-center justify-center bg-[var(--ce-bg)] text-[var(--ce-text)]', dims, className)}
      aria-hidden="true"
    >
      <Icon />
    </span>
  );
}

export function StatusPill({ label, tone, className }: { label: string; tone: string; className?: string }) {
  return (
    <span
      className={cn(
        tone,
        'inline-flex h-[22px] max-w-full items-center rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
        className,
      )}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

export function RequestStatusBadges({ request, className }: { request: WorkRequest; className?: string }) {
  const badges = requestBadges(request);
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1.5', className)}>
      {badges.map((badge) => (
        <StatusPill key={badge.label} label={badge.label} tone={badge.tone} />
      ))}
    </span>
  );
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  return (Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]).toUpperCase();
}

export function InitialsAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-fg-2',
        className,
      )}
      aria-hidden="true"
    >
      {initialsOf(name)}
    </span>
  );
}

export function personName(
  id: string | null | undefined,
  people: Map<string, DirectoryEntryResponse>,
  actor: ActorInfo,
): string {
  if (!id) return 'Unassigned';
  const entry = people.get(id);
  if (entry) return entry.displayName;
  if (id === actor.id) return actor.name || 'You';
  return 'Member';
}

export function teamName(teamId: string | null | undefined, teams: readonly { id: string; name: string }[]): string {
  if (!teamId) return 'General triage';
  const team = teams.find((candidate) => candidate.id === teamId);
  return team ? team.name : 'Team queue';
}

export function projectName(projectId: string | null | undefined, projects: readonly { id: string; name: string }[]): string | null {
  if (!projectId) return null;
  return projects.find((project) => project.id === projectId)?.name ?? 'Project';
}

export function Alert({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p
      role="alert"
      className={cn(
        'flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-700 dark:text-rose-300',
        className,
      )}
    >
      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export function InfoNotice({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p className={cn('rounded-md bg-muted/40 px-3 py-2 text-xs leading-relaxed text-fg-2', className)}>
      {children}
    </p>
  );
}

export function LoadingRows({ label = 'Loading requests' }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="space-y-3 px-4 py-4">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-3">
          <span className="h-8 w-8 shrink-0 animate-pulse rounded-lg bg-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 space-y-2">
            <span className="block h-3.5 w-2/3 animate-pulse rounded bg-muted" />
            <span className="block h-3 w-1/2 animate-pulse rounded bg-muted/80" />
            <span className="block h-3 w-4/5 animate-pulse rounded bg-muted/60" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function RetryButton({ onRetry, busy = false, label = 'Retry' }: { onRetry: () => void; busy?: boolean; label?: string }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={busy} className="max-sm:min-h-11">
      <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} aria-hidden="true" />
      {label}
    </Button>
  );
}
