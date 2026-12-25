/** Reads a soak folder (even from a stopped run) and writes `report.md`. */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { judgeSoak } from './judge.ts';
import type { Act, CalmMinute, RestReading, Sample, SoakConfig, SoakReport } from './types.ts';

const MB = 1024 * 1024;
const KB = 1024;
const fmtMem = (bytes: number | null): string => (bytes === null ? 'unknown' : `${(bytes / MB).toFixed(1)} MB`);
const fmtNum = (value: number | null): string => (value === null ? 'unknown' : String(value));
const fmtDrain = (label: string, r: RestReading | null): string =>
  r
    ? `- ${label}: ${new Date(r.t).toISOString()} — memory ${fmtMem(r.memoryBytes)}, files ${fmtNum(r.openFiles)}, threads ${fmtNum(r.threads)}`
    : `- ${label}: not recorded`;

function readNdjson<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Tolerate a partially written trailing line from an interrupted run.
    }
  }
  return out;
}

function folderBytes(dir: string): number {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += folderBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

export function formatReport(report: SoakReport): string {
  const lines = [
    report.headline,
    '',
    `Recipe: ${report.recipeName} | Mode: ${report.rehearsal ? 'rehearsal' : 'soak'} | Seed: ${report.seed} | Ran: ${Math.round(report.actualMs / 60_000)}/${Math.round(report.durationMs / 60_000)} min`,
    '',
  ];
  for (const row of report.rows) {
    lines.push(`- ${row.name}: ${row.outcome} — ${row.detail}`);
  }
  lines.push('', '## Rests');
  if (report.rests.length === 0) {
    lines.push('- none recorded');
  } else {
    lines.push('| Time | Memory | Joins so far | Returns so far |');
    lines.push('|---|---|---|---|');
    for (const r of report.rests) {
      lines.push(`| ${new Date(r.t).toISOString()} | ${fmtMem(r.memoryBytes)} | ${r.joinsSinceStart} | ${r.returnsSinceStart} |`);
    }
    const perJoin = report.memoryPerJoinBytes === null
      ? 'unknown'
      : `${(report.memoryPerJoinBytes / KB).toFixed(1)} KB/join`;
    lines.push(`- Memory per join (first to last rest): ${perJoin}`);
  }
  lines.push('', '## Empty drain', fmtDrain('Start', report.drain.start), fmtDrain('End', report.drain.end));
  lines.push(
    '',
    '## Needs',
    `- Peak container memory: ${report.needs.peakContainerMemoryMb === null ? 'unknown' : `${report.needs.peakContainerMemoryMb} MB`}`,
    `- Disk written per hour: ${report.needs.diskWrittenPerHourMb === null ? 'unknown' : `${report.needs.diskWrittenPerHourMb} MB/h`}`,
    `- Peak CPU cores: ${report.needs.peakCpuCores === null ? 'unknown' : `${report.needs.peakCpuCores}`}`,
  );
  if (report.gaps.length > 0) {
    lines.push('', '## Sample gaps > 60 s');
    for (const gap of report.gaps) {
      lines.push(`- ${new Date(gap.from).toISOString()} to ${new Date(gap.to).toISOString()} (${Math.round(gap.ms / 1000)} s)`);
    }
  }
  if (report.apiGaps.length > 0) {
    lines.push('', '## API silent > 60 s');
    for (const gap of report.apiGaps) {
      lines.push(`- ${new Date(gap.from).toISOString()} to ${new Date(gap.to).toISOString()} (${Math.round(gap.ms / 1000)} s)`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function reportFolder(out: string): { report: SoakReport; markdown: string } {
  const configPath = join(out, 'config.json');
  if (!existsSync(configPath)) throw new Error(`missing ${configPath}`);
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as SoakConfig;
  const acts = readNdjson<Act>(join(out, 'acts.ndjson'));
  const samples = readNdjson<Sample>(join(out, 'samples.ndjson'));
  const calmMinutes = readNdjson<CalmMinute>(join(out, 'calm-minutes.ndjson'));
  const report = judgeSoak({ config, acts, samples, calmMinutes, diskWrittenBytes: folderBytes(out) });
  const markdown = formatReport(report);
  writeFileSync(join(out, 'report.md'), markdown);
  return { report, markdown };
}
