/** How a person's calendar reads on the profile card. `unknown` (and any status not listed) shows nothing. */
export interface AvailabilityLabel {
  label: string;
  /** The Tailwind class of the status dot. */
  dotClass: string;
}

const LABELS: Record<string, AvailabilityLabel> = {
  available: { label: 'Available', dotClass: 'bg-emerald-500' },
  in_meeting: { label: 'In a meeting', dotClass: 'bg-violet-500' },
  busy: { label: 'Busy', dotClass: 'bg-amber-500' },
  ooo: { label: 'Out of office', dotClass: 'bg-muted-foreground' },
};

export function availabilityLabel(status: string | undefined): AvailabilityLabel | null {
  if (!status) return null;
  return LABELS[status] ?? null;
}
