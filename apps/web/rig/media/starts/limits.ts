/** Limits for comparing repeated starts between a reference and a candidate, fixed before the first run. */

export const BLOCKS_DEFAULT = 4;
export const STARTS_PER_BLOCK_DEFAULT = 5;

export const MIN_COUNTED_STARTS = 12;
export const MIN_ACTIVE_BLOCKS = 3;
/** Candidate void-for-load surplus that removes `not worse` (leaving `worse` intact). */
export const MORE_VOID_FOR_LOAD = 3;
/** Share of candidate block medians that must lie inside the limit when reference noise exceeds it. */
export const CANDIDATE_BLOCKS_INSIDE = 3 / 4;

/** How much more the candidate's median may be than the reference's on a narrow link. */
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
} as const;

/** How much more the candidate's median may be than the reference's on a jittery link. */
export const SHARE_LIMITS = {
  firstPictureMs: 1000,
  sharpMs: 3000,
  frozenMs: 2000,
  /** Additional shares never sharp per 10 counted starts (scaled to each server's count). */
  neverSharpPer10: 1,
} as const;
