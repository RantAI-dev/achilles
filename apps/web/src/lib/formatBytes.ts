/** `39 KB`, `380 MB`, `1.2 GB`. Empty when unknown. A limit passes `Math.floor`, so it never reads higher than it is. */
export function formatBytes(
  sizeBytes: number | null | undefined,
  round: (value: number) => number = Math.round
): string {
  if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return '';
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = sizeBytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value >= 10 || Number.isInteger(value) ? String(round(value)) : (round(value * 10) / 10).toFixed(1);
  return `${text} ${units[unit]}`;
}
