//! Retry backoff shared by the outbox dispatcher and the scheduled-jobs sweeper.

const MAX_BACKOFF_SECS: i64 = 60;

/// `min(2^attempts, 60)` seconds; a negative count counts as 0.
pub(crate) fn retry_backoff_secs(attempts: i32) -> i64 {
    let exp = u32::try_from(attempts.max(0)).unwrap_or(6).min(6);
    1_i64
        .checked_shl(exp)
        .unwrap_or(MAX_BACKOFF_SECS)
        .min(MAX_BACKOFF_SECS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_scales_exponentially_and_caps_at_60_seconds() {
        assert_eq!(retry_backoff_secs(-1), 1);
        assert_eq!(retry_backoff_secs(0), 1);
        assert_eq!(retry_backoff_secs(1), 2);
        assert_eq!(retry_backoff_secs(2), 4);
        assert_eq!(retry_backoff_secs(5), 32);
        assert_eq!(retry_backoff_secs(6), 60);
        assert_eq!(retry_backoff_secs(9), 60);
    }
}
