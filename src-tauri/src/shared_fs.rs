//! Shared helpers that do not belong to any single feature. Currently only a
//! monotonic epoch timestamp used by stores that persist row timestamps.

pub fn epoch_ms_now() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
