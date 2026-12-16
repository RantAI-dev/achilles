//! The `achilles-server seed-dev <path>` CLI subcommand (W1-4a).

mod apply;
mod fixtures;
mod fixtures_workspace;
mod plan;

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;
use std::str::FromStr;
use std::sync::Arc;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_blobs::{BlobService, S3ObjectStore};
use achilles_core::config::Config;
use achilles_db::{Db, DbError};
use achilles_perm::PgPermissionService;
use sqlx::Connection;
use sqlx::postgres::PgConnectOptions;

use crate::{ServerError, logging};

/// Password assigned to every activated fixture user during `seed-dev`.
pub const DEV_PASSWORD: &str = "achilles-dev-password";

const SEED_DEV_LOCK_KEY: &str = "achilles_seed_dev";

/// Runs `achilles-server seed-dev <path>` from the arguments after `seed-dev`.
#[must_use]
pub fn run_cli(args: &[OsString]) -> ExitCode {
    let Ok(dir) = parse_args(args) else {
        eprintln!("{}", crate::bootstrap::USAGE);
        return ExitCode::from(2);
    };

    if std::env::var("ACHILLES_ENV").as_deref() != Ok("development") {
        eprintln!("seed-dev error: refusing to run unless ACHILLES_ENV=development");
        return ExitCode::FAILURE;
    }

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => return failed(err),
    };

    if let Err(err) = logging::init_stderr(logging::level_filter(config.log_level)) {
        return failed(err);
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => return failed(err),
    };

    let validated = match fixtures::load(&dir) {
        Ok(validated) => validated,
        Err(err) => return failed(err),
    };

    let outcome = runtime.block_on(execute_seed(&config, &validated));
    match outcome {
        Ok((created, skipped)) => {
            tracing::info!(
                created = created as u64,
                skipped = skipped as u64,
                "seed-dev completed"
            );
            ExitCode::SUCCESS
        }
        Err(err) => failed(err),
    }
}

pub(crate) fn parse_args(args: &[OsString]) -> Result<PathBuf, ()> {
    let [raw] = args else {
        return Err(());
    };
    let text = raw.to_str().ok_or(())?;
    if text.is_empty() || text.starts_with('-') {
        return Err(());
    }
    Ok(PathBuf::from(text))
}

async fn execute_seed(
    config: &Config,
    validated: &fixtures::ValidatedFixtures,
) -> Result<(usize, usize), String> {
    // Photos that cannot load are skipped with one warning; the rest of the seed still runs.
    let skip_room_media = match room_media_warning(
        validated.room_media_requested,
        validated.calendar.is_some(),
        config.s3.is_some(),
    ) {
        Some(warning) => {
            eprintln!("{warning}");
            true
        }
        None => false,
    };
    let db = Db::connect_lazy(&config.db).map_err(|err| match err {
        DbError::InvalidUrl => ServerError::InvalidDatabaseUrl.to_string(),
        other => ServerError::Db(other).to_string(),
    })?;

    // Hold the session-level advisory lock on a dedicated connection outside the pool so
    // ACHILLES_DB_MAX_CONNECTIONS=1 cannot starve during preflight or apply.
    let options = PgConnectOptions::from_str(&config.db.url)
        .map_err(|_| ServerError::InvalidDatabaseUrl.to_string())?;
    let mut lock_conn = tokio::time::timeout(
        config.db.acquire_timeout,
        sqlx::PgConnection::connect_with(&options),
    )
    .await
    .map_err(|_| ServerError::Db(DbError::Timeout).to_string())?
    .map_err(|err| ServerError::Db(DbError::Query(err)).to_string())?;

    sqlx::query("SELECT pg_advisory_lock(hashtextextended($1, 0))")
        .bind(SEED_DEV_LOCK_KEY)
        .execute(&mut lock_conn)
        .await
        .map_err(|err| ServerError::Db(DbError::Query(err)).to_string())?;

    let result = run_locked(&db, config, validated, skip_room_media).await;

    let _ = sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
        .bind(SEED_DEV_LOCK_KEY)
        .execute(&mut lock_conn)
        .await;
    let _ = lock_conn.close().await;

    result
}

/// The warning for skipped room photos, or `None` when none are skipped. Photos need the calendar
/// rooms and blob storage. The warning names each missing reason on one line.
fn room_media_warning(
    requested: usize,
    calendar_present: bool,
    blob_storage_configured: bool,
) -> Option<String> {
    let mut reasons = Vec::new();
    if requested > 0 && !calendar_present {
        reasons.push("calendar.json is not present");
    }
    if requested > 0 && !blob_storage_configured {
        reasons.push(
            "ACHILLES_S3_ENDPOINT, ACHILLES_S3_BUCKET, ACHILLES_S3_ACCESS_KEY_ID and \
             ACHILLES_S3_SECRET_ACCESS_KEY are not set",
        );
    }
    if reasons.is_empty() {
        return None;
    }
    Some(format!(
        "seed-dev warning: room photos were skipped: {}",
        reasons.join("; ")
    ))
}

async fn run_locked(
    db: &Db,
    config: &Config,
    validated: &fixtures::ValidatedFixtures,
    skip_room_media: bool,
) -> Result<(usize, usize), String> {
    let seed_plan = plan::build(db.pool(), validated, skip_room_media).await?;
    let counts = (seed_plan.created_count(), seed_plan.skipped_count());

    if seed_plan.has_writes() {
        let auth = Arc::new(AuthService::new(
            db.pool().clone(),
            Arc::new(LogOnly),
            AuthSettings::from_config(&config.auth, &config.web),
        ));
        let blobs = match &config.s3 {
            Some(s3) => {
                let store = S3ObjectStore::new(s3).map_err(|err| err.to_string())?;
                Some(BlobService::new(
                    db.pool().clone(),
                    Arc::new(PgPermissionService::new(db.pool().clone())),
                    Arc::new(store),
                    s3.clone(),
                ))
            }
            None => None,
        };
        apply::execute(db.pool(), auth, blobs.as_ref(), validated, &seed_plan).await?;
    }

    Ok(counts)
}

fn failed(err: impl std::fmt::Display) -> ExitCode {
    let single_line = err.to_string().replace(['\r', '\n'], " ");
    eprintln!("seed-dev error: {single_line}");
    ExitCode::FAILURE
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn room_photos_are_skipped_with_one_warning_line_when_they_cannot_load() {
        // Nothing to skip: no photos, or photos that load.
        assert_eq!(room_media_warning(0, false, false), None);
        assert_eq!(room_media_warning(2, true, true), None);

        // Blob storage missing: one line naming the four variables, not the calendar.
        let no_s3 = room_media_warning(2, true, false).expect("warning without blob storage");
        assert!(no_s3.starts_with("seed-dev warning: "), "{no_s3}");
        assert!(!no_s3.starts_with("seed-dev error: "), "{no_s3}");
        assert!(no_s3.contains("room photos were skipped"), "{no_s3}");
        for name in [
            "ACHILLES_S3_ENDPOINT",
            "ACHILLES_S3_BUCKET",
            "ACHILLES_S3_ACCESS_KEY_ID",
            "ACHILLES_S3_SECRET_ACCESS_KEY",
        ] {
            assert!(no_s3.contains(name), "{no_s3}");
        }
        assert!(!no_s3.contains("calendar.json"), "{no_s3}");

        // Calendar absent: one line naming calendar.json, not the variables.
        let no_calendar = room_media_warning(2, false, true).expect("warning without calendar");
        assert!(
            no_calendar.starts_with("seed-dev warning: "),
            "{no_calendar}"
        );
        assert!(
            no_calendar.contains("calendar.json is not present"),
            "{no_calendar}"
        );
        assert!(!no_calendar.contains("ACHILLES_S3"), "{no_calendar}");

        // Both missing: still one line, with both reasons.
        let both = room_media_warning(2, false, false).expect("warning for both reasons");
        assert!(both.contains("calendar.json is not present"), "{both}");
        assert!(both.contains("ACHILLES_S3_ENDPOINT"), "{both}");
        assert!(!both.contains('\n'), "{both}");
    }

    fn os(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_single_non_flag_path_argument() {
        assert_eq!(
            parse_args(&os(&["apps/web/src/demo/fixtures"])).unwrap(),
            PathBuf::from("apps/web/src/demo/fixtures")
        );
        assert_eq!(
            parse_args(&os(&["/tmp/fixtures"])).unwrap(),
            PathBuf::from("/tmp/fixtures")
        );
    }

    #[test]
    fn rejects_missing_empty_flag_or_extra_arguments() {
        for bad in [
            &[][..],
            &[""],
            &["-"],
            &["--path"],
            &["--help"],
            &["a", "b"],
            &["fixtures", "--extra"],
        ] {
            assert!(parse_args(&os(bad)).is_err(), "{bad:?}");
        }
    }
}
