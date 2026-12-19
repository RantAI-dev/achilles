import { parseRfc3339Instant } from './calendarTime';
import { publishTo } from './callsEvents';
import type { CallerContext } from './handlers/auth';
import { computeMembershipStatus, type DemoStore } from './store';
import { assetAccess } from './workspaceAccess';
import { grantRoleRank } from './workspaceGrantAccess';
import type {
  AssetRecord,
  GrantRole,
  ShareLinkAudience,
  ShareLinkRecord,
} from './workspaceStore';

/** Most live links one asset may have (the server's `MAX_LIVE_LINKS`). A link is live while neither revoked nor expired. */
export const MAX_LIVE_SHARE_LINKS = 20;

/** The `conflict` message of the live-link cap. */
export const LIVE_LINKS_FULL_MESSAGE =
  'The asset already has 20 live share links. Revoke one or let one expire first.';

/** The `conflict` message of a change to a revoked link. */
export const SHARE_LINK_REVOKED_MESSAGE = 'The share link is revoked.';

export type ShareLinkStatus = 'live' | 'expired' | 'revoked' | 'creator_inactive';

export type ShareLinkRevokedReason =
  | 'revoked'
  | 'role_lowered'
  | 'expiry_shortened'
  | 'asset_trashed';

/** The audience of a create body: `members` or `members_and_guests`; anything else is refused. */
export function parseLinkAudience(raw: string): ShareLinkAudience | undefined {
  return raw === 'members' || raw === 'members_and_guests' ? raw : undefined;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * The SHA-256 hex of `text`, computed synchronously: the demo also runs on plain http in a
 * browser, where Web Crypto's digest is missing, so the token hash cannot use it.
 * Only the hash is ever stored (the server stores the same digest's bytes).
 */
export function hashShareLinkToken(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const message = new Uint8Array(paddedLength);
  message.set(bytes);
  message[bytes.length] = 0x80;
  const view = new DataView(message.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(paddedLength - 4, (bytes.length * 8) >>> 0);
  const w = new Uint32Array(64);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => (word >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

const LINK_EXPIRY_MS = 365 * 86_400_000;
const OFFSET_RE = /([+-])(\d{2}):(\d{2})$/;

/**
 * The expiry `raw` names, in epoch milliseconds, when it passes the server's `expiresAt` rule:
 * RFC 3339 with an offset (at most 15 hours, as PostgreSQL reads it), after `nowMs`, and at most
 * 365 days ahead. Null when it fails any part.
 */
export function validLinkExpiryMs(raw: string, nowMs: number): number | null {
  const offset = OFFSET_RE.exec(raw);
  if (offset && (Number(offset[2]) > 15 || Number(offset[3]) > 59)) return null;
  const instant = parseRfc3339Instant(raw);
  if (instant === null) return null;
  return instant > nowMs && instant <= nowMs + LINK_EXPIRY_MS ? instant : null;
}

/** Whether the link's expiry has passed at `nowMs` (an expiry exactly now is already expired). */
export function isShareLinkExpired(link: ShareLinkRecord, nowMs: number): boolean {
  return link.expiresAt !== null && Date.parse(link.expiresAt) <= nowMs;
}

/** How many links on the asset are live (not revoked, not expired) now, not counting `exceptLinkId`. */
export function liveShareLinkCount(
  store: DemoStore,
  orgId: string,
  assetId: string,
  nowMs: number,
  exceptLinkId?: string,
): number {
  return store.workspace.shareLinks.filter(
    (link) =>
      link.orgId === orgId &&
      link.assetId === assetId &&
      link.id !== exceptLinkId &&
      link.revokedAt === null &&
      !isShareLinkExpired(link, nowMs),
  ).length;
}

/** The stored link a token hash names in this org, if any. Another org's token is simply absent. */
export function shareLinkByTokenHash(store: DemoStore, orgId: string, tokenHash: string): ShareLinkRecord | undefined {
  return store.workspace.shareLinks.find((link) => link.orgId === orgId && link.tokenHash === tokenHash);
}

/** Records one opening of a link: the first open writes the row, later ones move `lastUsedAt`. */
export function recordShareLinkUse(store: DemoStore, orgId: string, linkId: string, userId: string): void {
  const now = store.nowIso();
  const existing = store.workspace.shareLinkUses.find(
    (use) => use.orgId === orgId && use.linkId === linkId && use.userId === userId,
  );
  if (existing) {
    existing.lastUsedAt = now;
  } else {
    store.workspace.shareLinkUses.push({ orgId, linkId, userId, firstUsedAt: now, lastUsedAt: now });
  }
}

/** Sends `share_link.revoked` to each person who opened the link, and to no one else. */
export function publishShareLinkRevoked(
  store: DemoStore,
  orgId: string,
  assetId: string,
  linkId: string,
  reason: ShareLinkRevokedReason,
): void {
  const recipients = store.workspace.shareLinkUses
    .filter((use) => use.orgId === orgId && use.linkId === linkId)
    .map((use) => use.userId)
    .sort();
  for (const userId of recipients) {
    publishTo(store, orgId, userId, 'share_link.revoked', { shareLinkId: linkId, assetId, reason });
  }
}

/** What a link's creator may do on the asset now. */
export interface CreatorStanding {
  /** The creator's own role on the asset, the owner counted as an editor. */
  role: GrantRole;
  canShare: boolean;
}

/** Whether a creator with this standing still may share the asset at `linkRole`. */
export function standingQualifies(standing: CreatorStanding | null, linkRole: GrantRole): boolean {
  return standing !== null && standing.canShare && grantRoleRank(standing.role) >= grantRoleRank(linkRole);
}

/**
 * The creator's standing on `asset` (the server's `creator_standing`, decision 9): null when the
 * creator is no longer an active non-guest member; the asset's owner always qualifies as an
 * editor who may share. Computed from the live roster on every read.
 */
export function creatorStanding(store: DemoStore, asset: AssetRecord, creatorId: string): CreatorStanding | null {
  const membership = store.findMembership(asset.orgId, creatorId);
  const user = store.users.get(creatorId);
  if (!membership || !user || membership.role === 'guest') return null;
  if (computeMembershipStatus(user, membership) !== 'active') return null;
  if (asset.ownerId === creatorId) return { role: 'editor', canShare: true };
  const creatorCaller: CallerContext = {
    userId: creatorId,
    orgId: asset.orgId,
    role: membership.role,
    user,
    membership,
    org: store.orgs.get(asset.orgId) ?? { id: asset.orgId, name: '' },
  };
  const access = assetAccess(store, asset, creatorCaller);
  const role: GrantRole =
    access.role === 'commenter' ? 'commenter' : access.role === 'viewer' ? 'viewer' : 'editor';
  return { role, canShare: access.canShare };
}

/**
 * The status one link shows (Behaviour 16): revoked, then expired, then a creator who no longer
 * qualifies, else live. `cache` holds each creator's standing for one request.
 */
export function shareLinkStatus(
  store: DemoStore,
  asset: AssetRecord,
  link: ShareLinkRecord,
  nowMs: number,
  cache?: Map<string, CreatorStanding | null>,
): ShareLinkStatus {
  if (link.revokedAt !== null) return 'revoked';
  if (isShareLinkExpired(link, nowMs)) return 'expired';
  let standing: CreatorStanding | null | undefined = cache?.get(link.createdBy);
  if (standing === undefined) {
    standing = creatorStanding(store, asset, link.createdBy);
    cache?.set(link.createdBy, standing);
  }
  return standingQualifies(standing, link.role) ? 'live' : 'creator_inactive';
}
