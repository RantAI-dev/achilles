// What a screen says about one file version.
import type { FileVersion } from '../../../api/clients/fileVersionTypes';
import { formatBytes } from '../../../lib/formatBytes';
import { formatVersionDay, formatVersionTime } from '../versionTime';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The age rule's days for an old version, and the time it still stays once it is no longer kept. */
const KEPT_MS = 30 * DAY_MS;
const UNPIN_GRACE_MS = DAY_MS;

export const versionTitle = (version: FileVersion) => `Version ${version.versionNumber}`;

/** Who made it, when and how large. */
export function versionDetail(version: FileVersion): string {
  return [
    version.createdBy?.displayName ?? 'Deleted account',
    formatVersionTime(version.createdAt),
    formatBytes(version.sizeBytes),
  ].join(' · ');
}

export function keptUntilLine(version: FileVersion): string | null {
  if (version.keptUntil === null) return null;
  return `Deleted after ${formatVersionDay(version.keptUntil)}, or sooner when 100 newer versions exist`;
}

/** Whether "Stop keeping" would leave the age rule only the grace time before it deletes this one. */
export function goesSoonUnkept(version: FileVersion, now: number = Date.now()): boolean {
  if (version.isCurrent || version.supersededAt === null) return false;
  return Date.parse(version.supersededAt) + KEPT_MS <= now + UNPIN_GRACE_MS;
}
