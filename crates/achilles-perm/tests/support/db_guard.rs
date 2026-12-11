//! Drops the databases a PostgreSQL test created, on every exit path (panic included).
//!
//! `finish()` in the test-support structs drops through `drop_all` and then `disarm`s this
//! guard. A test that panics or returns early without `finish()` drops the guard instead:
//! `Drop` spawns a fresh thread with its own current-thread runtime and its own connection,
//! because the panicking task's runtime and pools may be unusable while unwinding. Each name
//! is dropped on its own, so one failed drop never skips the rest, and a failed drop in
//! `Drop` is logged, never panicked on: `Drop` must not panic while panicking.

use std::fmt::Arguments;
use std::io::Write;

use sqlx::AssertSqlSafe;
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};

/// Writes to stderr ignoring errors: `eprintln!` panics when stderr writes fail, and a
/// panic inside `Drop` while unwinding aborts the test binary.
fn log(message: Arguments<'_>) {
    let _ = writeln!(std::io::stderr(), "{message}");
}

/// The databases one test created, plus how to reach the server to drop them.
pub struct DbGuard {
    options: Option<PgConnectOptions>,
    names: Vec<String>,
    armed: bool,
}

impl DbGuard {
    /// An armed guard owning no databases yet; `track` each name as its database is created.
    pub fn new(options: PgConnectOptions) -> Self {
        Self {
            options: Some(options),
            names: Vec::new(),
            armed: true,
        }
    }

    /// Takes ownership of one created database name.
    pub fn track(&mut self, name: impl Into<String>) {
        self.names.push(name.into());
    }

    /// Stops `Drop` from dropping anything: the caller has already dropped every name.
    pub fn disarm(&mut self) {
        self.armed = false;
        self.names.clear();
        self.options = None;
    }

    /// Drops every tracked database on `admin`, one by one. Returns the names whose drop
    /// failed, with the error, in tracking order; only a name missing from the list was
    /// dropped. A failure never skips the names after it.
    pub async fn drop_all(&self, admin: &PgPool) -> Vec<(String, String)> {
        let mut failures = Vec::new();
        for name in &self.names {
            if let Err(err) = drop_one(admin, name).await {
                failures.push((name.clone(), err.to_string()));
            }
        }
        failures
    }
}

/// Drops every database `guard` owns through `admin`, disarms it, and panics if any drop
/// failed — after trying all of them. The `finish()` in every test-support struct is this,
/// so the track/drop/disarm/assert scaffolding lives in one place.
pub async fn finish_all(guard: &mut DbGuard, admin: &PgPool) {
    let failures = guard.drop_all(admin).await;
    guard.disarm();
    assert!(failures.is_empty(), "drop test databases: {failures:?}");
}

async fn drop_one(admin: &PgPool, name: &str) -> Result<(), sqlx::Error> {
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS \"{name}\" WITH (FORCE)"
    )))
    .execute(admin)
    .await
    .map(|_| ())
}

impl Drop for DbGuard {
    fn drop(&mut self) {
        if !self.armed || self.names.is_empty() {
            return;
        }
        let Some(options) = self.options.take() else {
            return;
        };
        let names = std::mem::take(&mut self.names);
        let logged = names.clone();
        self.armed = false;
        // A fresh thread and runtime: the unwinding task's runtime may be gone or panicking,
        // and blocking it here would deadlock against its own pools. `Builder::spawn` because
        // `thread::spawn` panics when the OS refuses a thread, and a panic in `Drop` while
        // unwinding aborts the whole test binary: a refused thread only loses the cleanup.
        let handle = match std::thread::Builder::new().spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    log(format_args!(
                        "db_guard: no runtime to drop {names:?}: {err}"
                    ));
                    return;
                }
            };
            runtime.block_on(async move {
                // Bounded connect and statement: a server that accepts the connection and
                // then stops answering must not hang a panicking (or returning) test forever.
                let admin = match PgPoolOptions::new()
                    .max_connections(1)
                    .acquire_timeout(std::time::Duration::from_secs(30))
                    .connect_with(options.options([("statement_timeout", "30s")]))
                    .await
                {
                    Ok(admin) => admin,
                    Err(err) => {
                        log(format_args!(
                            "db_guard: cannot connect to drop {names:?}: {err}"
                        ));
                        return;
                    }
                };
                for name in &names {
                    if let Err(err) = drop_one(&admin, name).await {
                        log(format_args!("db_guard: dropping {name:?} failed: {err}"));
                    }
                }
                admin.close().await;
            })
        }) {
            Ok(handle) => handle,
            Err(err) => {
                log(format_args!(
                    "db_guard: cannot spawn the cleanup thread to drop {logged:?}: {err}"
                ));
                return;
            }
        };
        if handle.join().is_err() {
            log(format_args!(
                "db_guard: the cleanup thread panicked; some of {logged:?} may remain"
            ));
        }
    }
}
