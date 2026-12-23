//! The `achilles-server bootstrap` CLI subcommand (W1-4 plan behaviours 36 to 39).

use std::ffi::OsString;
use std::process::ExitCode;
use std::sync::Arc;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_contacts::bootstrap::BootstrapOutput;
use achilles_core::config::Config;
use achilles_db::{Db, DbError};
use serde::Serialize;

use crate::{ServerError, logging};

/// Usage text printed on exit code 2. The first two lines are asserted by existing tests.
pub const USAGE: &str = "usage: achilles-server [openapi|migrate]\n       achilles-server bootstrap --org <name> --owner <email> [--json]\n       achilles-server seed-dev <path>\n       achilles-server office-worker <task> [args]";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BootstrapArgs {
    pub org: String,
    pub owner: String,
    pub json: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapJson {
    organization_id: String,
    owner_user_id: String,
    invite_link: String,
}

/// Runs `achilles-server bootstrap ...` from the arguments after `bootstrap`.
#[must_use]
pub fn run_cli(args: &[OsString]) -> ExitCode {
    let Ok(parsed) = parse_args(args) else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };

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

    let result: Result<BootstrapOutput, String> = runtime.block_on(async {
        let db = Db::connect_lazy(&config.db).map_err(|err| match err {
            DbError::InvalidUrl => ServerError::InvalidDatabaseUrl.to_string(),
            other => ServerError::Db(other).to_string(),
        })?;
        let auth = AuthService::new(
            db.pool().clone(),
            Arc::new(LogOnly),
            AuthSettings::from_config(&config.auth, &config.web),
        );
        achilles_contacts::bootstrap::bootstrap(db.pool(), &auth, &parsed.org, &parsed.owner)
            .await
            .map_err(|err| err.to_string())
    });

    let output = match result {
        Ok(output) => output,
        Err(err) => return failed(err),
    };

    if parsed.json {
        let body = BootstrapJson {
            organization_id: output.organization_id.to_string(),
            owner_user_id: output.owner_user_id.to_string(),
            invite_link: output.invite_link,
        };
        match serde_json::to_string(&body) {
            Ok(line) => println!("{line}"),
            Err(err) => return failed(err),
        }
    } else {
        println!("{}", output.invite_link);
    }

    ExitCode::SUCCESS
}

pub(crate) fn parse_args(args: &[OsString]) -> Result<BootstrapArgs, ()> {
    let mut org: Option<String> = None;
    let mut owner: Option<String> = None;
    let mut json = false;
    let mut idx = 0;

    while let Some(raw) = args.get(idx) {
        let flag = raw.to_str().ok_or(())?;
        match flag {
            "--org" => {
                if org.is_some() {
                    return Err(());
                }
                idx += 1;
                let value = args.get(idx).and_then(|v| v.to_str()).ok_or(())?;
                org = Some(value.to_owned());
            }
            "--owner" => {
                if owner.is_some() {
                    return Err(());
                }
                idx += 1;
                let value = args.get(idx).and_then(|v| v.to_str()).ok_or(())?;
                owner = Some(value.to_owned());
            }
            "--json" => {
                if json {
                    return Err(());
                }
                json = true;
            }
            _ => return Err(()),
        }
        idx += 1;
    }

    match (org, owner) {
        (Some(org), Some(owner)) => Ok(BootstrapArgs { org, owner, json }),
        _ => Err(()),
    }
}

fn failed(err: impl std::fmt::Display) -> ExitCode {
    let single_line = err.to_string().replace(['\r', '\n'], " ");
    eprintln!("bootstrap error: {single_line}");
    ExitCode::FAILURE
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn os(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_valid_bootstrap_arguments_in_any_order() {
        let plain = parse_args(&os(&["--org", "Acme", "--owner", "a@acme.test"])).unwrap();
        assert_eq!(
            plain,
            BootstrapArgs {
                org: "Acme".to_owned(),
                owner: "a@acme.test".to_owned(),
                json: false,
            }
        );

        let with_json =
            parse_args(&os(&["--json", "--owner", "a@acme.test", "--org", "Acme"])).unwrap();
        assert_eq!(
            with_json,
            BootstrapArgs {
                org: "Acme".to_owned(),
                owner: "a@acme.test".to_owned(),
                json: true,
            }
        );
    }

    #[test]
    fn rejects_missing_repeated_unknown_or_extra_arguments() {
        for bad in [
            &[][..],
            &["--org", "Acme"],
            &["--owner", "a@acme.test"],
            &["--org", "A", "--org", "B", "--owner", "a@acme.test"],
            &[
                "--org",
                "A",
                "--owner",
                "a@acme.test",
                "--owner",
                "b@acme.test",
            ],
            &["--org", "A", "--owner", "a@acme.test", "--json", "--json"],
            &["--org", "A", "--owner", "a@acme.test", "--colour", "red"],
            &["--org", "A", "--owner", "a@acme.test", "extra"],
            &["--org"],
            &["--owner"],
        ] {
            assert!(parse_args(&os(bad)).is_err(), "{bad:?}");
        }
    }
}
