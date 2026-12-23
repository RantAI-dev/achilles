use std::ffi::OsString;
use std::process::ExitCode;

use achilles_core::config::Config;
use achilles_db::{Db, DbError};
use achilles_server::{ServerError, bootstrap, logging, openapi, run, seed_dev};

mod office_worker;

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [] => {}
        [arg] if arg == "openapi" => {
            return match openapi::spec_json() {
                Ok(json) => {
                    print!("{json}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("openapi error: {err}");
                    ExitCode::FAILURE
                }
            };
        }
        [arg] if arg == "migrate" => return migrate(),
        [arg, rest @ ..] if arg == "bootstrap" => return bootstrap::run_cli(rest),
        [arg, rest @ ..] if arg == "seed-dev" => return seed_dev::run_cli(rest),
        [arg, rest @ ..] if arg == achilles_office::SUBCOMMAND => {
            return office_worker::run_cli(rest);
        }
        _ => {
            eprintln!("{}", bootstrap::USAGE);
            return ExitCode::from(2);
        }
    }

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("configuration error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = logging::init(logging::level_filter(config.log_level)) {
        eprintln!("logging error: {err}");
        return ExitCode::FAILURE;
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("runtime error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = runtime.block_on(run(config)) {
        eprintln!("{err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}

/// The `migrate` subcommand: applies the embedded migrations to `DATABASE_URL` and exits. It is a
/// deploy step, never part of serving (docs/cutover.md). Logs go to stderr so the command composes
/// in pipelines; the only output is one `migrations applied` line.
fn migrate() -> ExitCode {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => return migrate_failed(err),
    };

    if let Err(err) = logging::init_stderr(logging::level_filter(config.log_level)) {
        return migrate_failed(err);
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => return migrate_failed(err),
    };

    let applied = runtime.block_on(async {
        let db = Db::connect_lazy(&config.db).map_err(|err| match err {
            DbError::InvalidUrl => ServerError::InvalidDatabaseUrl,
            other => ServerError::Db(other),
        })?;
        achilles_db::migrate(&db).await.map_err(ServerError::from)
    });
    let applied = match applied {
        Ok(applied) => applied,
        Err(err) => return migrate_failed(err),
    };

    tracing::info!(
        count = u64::try_from(applied).unwrap_or(u64::MAX),
        "migrations applied"
    );
    ExitCode::SUCCESS
}

/// One `migrate error: ` line on stderr and exit 1, whatever failed: configuration, connection or
/// migration. Errors never echo their values (no URLs, no passwords).
fn migrate_failed(err: impl std::fmt::Display) -> ExitCode {
    eprintln!("migrate error: {err}");
    ExitCode::FAILURE
}
