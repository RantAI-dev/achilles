import type { Source, StatsEvent } from '../types.ts';

type Row = Record<string, unknown> & { type: string };

const numbers = [
  'packetsLost', 'framesDecoded', 'framesSent', 'frameHeight', 'totalFreezesDuration',
  'concealedSamples', 'silentConcealedSamples', 'totalSamplesReceived',
  'insertedSamplesForDeceleration', 'removedSamplesForAcceleration',
] as const;
const texts = ['rid', 'qualityLimitationReason'] as const;

/** The media rows of one `getStats` report. What a browser does not have stays absent. */
export function mediaRows(
  report: ReadonlyMap<string, unknown>,
  about: { t: number; who: string; from: string; source: Source },
  sentCodec?: string,
): StatsEvent[] {
  const rows: StatsEvent[] = [];
  for (const value of report.values()) {
    const row = value as Row;
    if (row.type !== 'inbound-rtp' && row.type !== 'outbound-rtp') continue;
    const dir = row.type === 'inbound-rtp' ? 'in' : 'out';
    const event: StatsEvent = { k: 'stats', ...about, dir };
    for (const name of numbers) if (typeof row[name] === 'number') event[name] = row[name];
    for (const name of texts) if (typeof row[name] === 'string') event[name] = row[name];
    const packets = row.packetsReceived ?? row.packetsSent;
    const bytes = row.bytesReceived ?? row.bytesSent;
    if (typeof packets === 'number') event.packets = packets;
    if (typeof bytes === 'number') event.bytes = bytes;
    const codec = (report.get(String(row.codecId)) as { mimeType?: string } | undefined)?.mimeType;
    // `getStats` calls sound with a second copy (RED) `audio/opus` too, only the SDP tells them apart.
    const named = dir === 'out' && sentCodec ? sentCodec : codec;
    if (named) event.codec = named;
    rows.push(event);
  }
  return rows;
}

export interface ChosenPair {
  local: string;
  remote: string;
}

/** The candidate pair media goes over, null while there is none. */
export function chosenPair(report: ReadonlyMap<string, unknown>): ChosenPair | null {
  const rows = [...report.values()] as Row[];
  const transport = rows.find((row) => row.type === 'transport' && row.selectedCandidatePairId);
  const pair =
    (transport && (report.get(String(transport.selectedCandidatePairId)) as Row | undefined)) ??
    // Firefox has no transport row, but marks the pair itself.
    rows.find((row) => row.type === 'candidate-pair' && row.selected === true);
  if (!pair) return null;
  const end = (id: unknown): string => {
    const candidate = report.get(String(id)) as Row | undefined;
    if (!candidate) return 'unknown';
    const tcp = candidate.tcpType ? ` ${String(candidate.tcpType)}` : '';
    return `${String(candidate.candidateType)} ${String(candidate.protocol)}${tcp} port ${String(candidate.port)}`;
  };
  return { local: end(pair.localCandidateId), remote: end(pair.remoteCandidateId) };
}
