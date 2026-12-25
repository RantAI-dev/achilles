/** Limits for comparing repeated starts between a reference and a candidate, fixed before the first run. */

export const BLOCKS_DEFAULT = 4;
export const STARTS_PER_BLOCK_DEFAULT = 5;

export const MIN_COUNTED_STARTS = 12;
export const MIN_ACTIVE_BLOCKS = 3;
export const MIN_USABLE_PAIRS = 3;
/** Candidate starts that must lie inside the limit against the reference median. */
export const SINGLE_STARTS_INSIDE = 0.8;
/** Or this much less than the reference's own share: without it two equal servers miss that share every other time. */
export const SINGLE_STARTS_BESIDE = 0.1;
/** Candidate starts slower than the slowest reference start plus the limit that remove `not worse`: catches a hidden tail. */
export const SLOWER_THAN_ALL_STARTS = 2;
/** Share of neighbouring block pairs that must agree for `not worse` (inside) or `worse` (outside). */
export const NEIGHBOUR_PAIRS_SHARE = 3 / 4;
/** For count rows, `worse` needs at least this many more failed starts than the reference rate implies. */
export const COUNT_WORSE_EXCESS = 2;
/** Load-void share difference (candidate minus reference) removing `not worse` (+15 pts) or `worse` (-15 pts). */
export const LOAD_SHARE_GAP = 0.15;

/** How much more the candidate's median (or rate per 10 starts) may be than the reference's on a narrow link. */
export const JOIN_LIMITS = {
  connectedMs: 500,
  soundMs: 500,
  pictureMs: 1000,
  filled0To5: 5,
  filled5To10: 10,
  filled10To20: 2,
  gap0To5Ms: 500,
  gap5To10Ms: 500,
  gap10To20Ms: 500,
  neverConnectedPer10: 0,
  neverHeardPer10: 0,
  neverSeenPer10: 1,
} as const;

/** How much more the candidate's median (or rate per 10 starts) may be than the reference's on a jittery link. */
export const SHARE_LIMITS = {
  firstPictureMs: 1000,
  sharpMs: 3000,
  frozenMs: 2000,
  /** Additional shares never sharp per 10 counted starts (scaled to each server's count). */
  neverSharpPer10: 1,
} as const;
