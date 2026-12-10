import { requireSubtle } from '../lib/subtleCrypto';

export const DEMO_LIVEKIT_KEY = 'contract-livekit-key';
export const DEMO_LIVEKIT_SECRET = 'contract-livekit-secret-0123456789abcdef';
export const DEMO_LIVEKIT_URL = 'ws://127.0.0.1:7880';
export const JOIN_TOKEN_TTL_SECS = 60;
const WEBHOOK_CLOCK_SKEW_SECS = 10;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

let cachedSignKey: Promise<CryptoKey> | null = null;
let cachedVerifyKey: Promise<CryptoKey> | null = null;

function getHmacKey(usage: 'sign' | 'verify'): Promise<CryptoKey> {
  if (usage === 'sign') {
    if (!cachedSignKey) {
      cachedSignKey = requireSubtle().importKey(
        'raw',
        utf8Encoder.encode(DEMO_LIVEKIT_SECRET),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
    }
    return cachedSignKey;
  }
  if (!cachedVerifyKey) {
    cachedVerifyKey = requireSubtle().importKey(
      'raw',
      utf8Encoder.encode(DEMO_LIVEKIT_SECRET),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
  }
  return cachedVerifyKey;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(raw: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(raw)) return null;
  const padLen = (4 - (raw.length % 4)) % 4;
  if (padLen === 3) return null;
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64Standard(raw: string): Uint8Array | null {
  try {
    const binary = atob(raw);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export interface JoinTokenGrant {
  identity: string;
  name: string;
  metadata: string;
}

export interface SignedJoinToken {
  token: string;
  expiresAtSecs: number;
}

/** Signs a 60 s HS256 LiveKit join token using Web Crypto. */
export async function signJoinToken(
  roomName: string,
  grant: JoinTokenGrant,
  nowSecs: number
): Promise<SignedJoinToken> {
  const exp = nowSecs + JOIN_TOKEN_TTL_SECS;
  const headerB64 = encodeBase64Url(utf8Encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const claimsB64 = encodeBase64Url(
    utf8Encoder.encode(
      JSON.stringify({
        iss: DEMO_LIVEKIT_KEY,
        sub: grant.identity,
        name: grant.name,
        metadata: grant.metadata,
        nbf: nowSecs,
        exp,
        video: {
          room: roomName,
          roomJoin: true,
          canPublish: true,
          canSubscribe: true,
          canPublishData: true,
        },
      })
    )
  );
  const signingInput = `${headerB64}.${claimsB64}`;
  const key = await getHmacKey('sign');
  const sigBuf = await requireSubtle().sign('HMAC', key, utf8Encoder.encode(signingInput));
  const sigB64 = encodeBase64Url(new Uint8Array(sigBuf));
  return {
    token: `${signingInput}.${sigB64}`,
    expiresAtSecs: exp,
  };
}

/**
 * Verifies a LiveKit webhook Authorization JWT (`Bearer <jwt>` or raw `<jwt>`) and body SHA-256
 * digest against `DEMO_LIVEKIT_KEY` and `DEMO_LIVEKIT_SECRET` at `nowSecs`.
 */
export async function verifyLiveKitWebhook(
  authorization: string,
  bodyBytes: Uint8Array,
  nowSecs: number
): Promise<boolean> {
  const stripped = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : authorization;
  const token = stripped.trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerB64, claimsB64, sigB64] = parts;
  if (!headerB64 || !claimsB64 || !sigB64) return false;

  const headerBytes = decodeBase64Url(headerB64);
  if (!headerBytes) return false;
  let header: unknown;
  try {
    header = JSON.parse(utf8Decoder.decode(headerBytes));
  } catch {
    return false;
  }
  if (typeof header !== 'object' || header === null || (header as { alg?: unknown }).alg !== 'HS256') {
    return false;
  }

  const sigBytes = decodeBase64Url(sigB64);
  if (!sigBytes) return false;
  const key = await getHmacKey('verify');
  const sigCopy = new Uint8Array(sigBytes.length);
  sigCopy.set(sigBytes);
  const validSig = await requireSubtle().verify(
    'HMAC',
    key,
    sigCopy,
    utf8Encoder.encode(`${headerB64}.${claimsB64}`)
  );
  if (!validSig) return false;

  const claimsBytes = decodeBase64Url(claimsB64);
  if (!claimsBytes) return false;
  let claims: unknown;
  try {
    claims = JSON.parse(utf8Decoder.decode(claimsBytes));
  } catch {
    return false;
  }
  if (typeof claims !== 'object' || claims === null) return false;
  const c = claims as { iss?: unknown; nbf?: unknown; exp?: unknown; sha256?: unknown };
  if (c.iss !== DEMO_LIVEKIT_KEY) return false;
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp)) return false;
  if (nowSecs > c.exp + WEBHOOK_CLOCK_SKEW_SECS) return false;
  if (c.nbf !== undefined) {
    if (typeof c.nbf !== 'number' || !Number.isFinite(c.nbf)) return false;
    if (nowSecs < c.nbf - WEBHOOK_CLOCK_SKEW_SECS) return false;
  }
  if (typeof c.sha256 !== 'string') return false;

  const claimedDigest = decodeBase64Standard(c.sha256);
  if (!claimedDigest) return false;
  const bodyCopy = new Uint8Array(bodyBytes.length);
  bodyCopy.set(bodyBytes);
  const actualBuf = await requireSubtle().digest('SHA-256', bodyCopy);
  return constantTimeEqual(claimedDigest, new Uint8Array(actualBuf));
}
