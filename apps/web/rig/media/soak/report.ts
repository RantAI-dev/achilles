/** Reads a soak folder (even from a stopped run) and writes `report.md`. */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENDS_LOG, formatEndedSection, readEndedLogFile } from './endedByServer.ts';
import { judgeSoak } from './judge.ts';
import { readNdjsonChecked } from './ndjson.ts';
import { isOwnServer, readServerEndsFile } from './serverEnds.ts';
import { saidInEvents, SESSIONS, type SessionLine } from './sessions.ts';
import type { Act, CalmMinute, NdjsonIssue, RestReading, Sample, SoakConfig, SoakReport } from './types.ts';

const MB = 1024 * 1024;
const KB = 1024;
const fmtMem = (bytes: number | null): string => (bytes === null ? 'unknown' : `${(bytes / MB).toFixed(1)} MB`);
const fmtNum = (value: number | null): string => (value === null ? 'unknown' : String(value));
const fmtDrain = (label: string, r: RestReading | null): string =>
  r
    ? `- ${label}: ${new Date(r.t).toISOString()} — memory ${fmtMem(r.memoryBytes)}, files ${fmtNum(r.openFiles)}, threads ${fmtNum(r.threads)}`
    : `- ${label}: not recorded`;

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
  if (report.rehearsal && report.latePageTried === false) {
    lines.push('', 'No late page was tried: nobody loaded the page again after 23 minutes.');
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
  const memory = report.needs.browserMemory;
  lines.push(
    memory
      ? `- Browser memory: first ${memory.firstMb} MB, highest ${memory.highestMb} MB, last ${memory.lastMb} MB, limit ${memory.limit}`
      : '- Browser memory: unknown',
  );
  if (!isOwnServer(report.recipeName)) {
    lines.push('- Connection ends: not read (server recipe writes no such log)');
  }
  const endsCost = report.needs.endsCost;
  if (endsCost) {
    lines.push(`- Connection recorder: highest memory ${endsCost.highestMb} MB, mean CPU ${endsCost.meanCpuCores === null ? 'unknown' : `${endsCost.meanCpuCores} cores`}`);
  } else if (!report.endedSummary) {
    lines.push(`- Connection recorder: not read (logs/${ENDS_LOG} missing)`);
  }
  if (report.endedSummary) lines.push(...formatEndedSection(report.endedSummary));
  if (report.soundByWay?.length) {
    lines.push('', '## Sound by way');
    for (const w of report.soundByWay) {
      const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
      lines.push(`- ${w.way}: median ${percent(w.medianShare)} silent, highest ${percent(w.highestShare)}, bad minutes ${w.badMinutes}`);
    }
  }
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
  if (report.unreadableFiles && report.unreadableFiles.length > 0) {
    lines.push('', '## Unreadable lines');
    for (const u of report.unreadableFiles) {
      lines.push(`- ${u.file}: ${u.unreadable} unreadable line(s)${u.onlyLast ? ' (only the last line)' : ''}`);
    }
  }
  if (report.lkExits && report.lkExits.length > 0) {
    lines.push('', `## Early lk exits (${report.lkExits.length})`);
    for (const exit of report.lkExits.slice(0, 20)) {
      lines.push(`- ${new Date(exit.t).toISOString()} ${exit.part}${exit.room ? ` (${exit.room})` : ''}: ${exit.line}`);
    }
    if (report.lkExits.length > 20) {
      lines.push(`- and ${report.lkExits.length - 20} more`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function reportFolder(out: string): { report: SoakReport; markdown: string } {
  const configPath = join(out, 'config.json');
  if (!existsSync(configPath)) throw new Error(`missing ${configPath}`);
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as SoakConfig;
  const acts = readNdjsonChecked<Act>(join(out, 'acts.ndjson'), 't');
  const samples = readNdjsonChecked<Sample>(join(out, 'samples.ndjson'), 'sample');
  const calmMinutes = readNdjsonChecked<CalmMinute>(join(out, 'calm-minutes.ndjson'), 'span');
  const recorded = existsSync(join(out, SESSIONS));
  const sessions = readNdjsonChecked<SessionLine>(join(out, SESSIONS), 't');
  const events = join(out, 'events.ndjson');
  if (!recorded && existsSync(events)) sessions.items = saidInEvents(events, config.calmPeople.at(-1)!, acts.items);
  const unreadableFiles: NdjsonIssue[] = [
    ...(acts.unreadable > 0 ? [{ file: 'acts.ndjson', unreadable: acts.unreadable, onlyLast: acts.onlyLast }] : []),
    ...(samples.unreadable > 0 ? [{ file: 'samples.ndjson', unreadable: samples.unreadable, onlyLast: samples.onlyLast }] : []),
    ...(calmMinutes.unreadable > 0 ? [{ file: 'calm-minutes.ndjson', unreadable: calmMinutes.unreadable, onlyLast: calmMinutes.onlyLast }] : []),
    ...(sessions.unreadable > 0 ? [{ file: SESSIONS, unreadable: sessions.unreadable, onlyLast: sessions.onlyLast }] : []),
  ];
  const serverEnds = isOwnServer(config.recipeName) ? readServerEndsFile(join(out, 'logs', 'server.log')) : undefined;
  const endedLog = readEndedLogFile(join(out, 'logs', ENDS_LOG));
  const report = judgeSoak({
    config,
    acts: acts.items,
    samples: samples.items,
    calmMinutes: calmMinutes.items,
    sessions: sessions.items,
    serverEnds,
    endedLog,
    unreadableFiles,
    diskWrittenBytes: folderBytes(out),
  });
  const markdown = formatReport(report);
  writeFileSync(join(out, 'report.md'), markdown);
  return { report, markdown };
}
