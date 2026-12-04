const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
});

/**
 * Format an ISO timestamp relative to `now` ("now", "5m", "3h", "2d" up to 6 days,
 * then "1 Dec"; a date in an earlier year includes the year, like the day header).
 */
export function formatRelative(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  const diffMs = now.getTime() - date.getTime();
  if (diffMs < 60_000) {
    return 'now';
  }

  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 60) {
    return `${diffMinutes}m`;
  }

  const diffHours = Math.floor(diffMs / 3_600_000);
  if (diffHours < 24) {
    return `${diffHours}h`;
  }

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays <= 6) {
    return `${diffDays}d`;
  }

  const base = SHORT_DATE_FORMATTER.format(date);
  return date.getFullYear() !== now.getFullYear()
    ? `${base} ${date.getFullYear()}`
    : base;
}
