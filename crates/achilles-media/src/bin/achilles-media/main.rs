//! The media server: the engine on its thread, and the signalling for the clients.

mod log_lines;

use std::error::Error;
use std::process::ExitCode;

use achilles_media::shell::{CUT_OFF_EXIT_CODE, Ending, end, serve, settings::Settings};
use achilles_media::{Started, start};
use tokio::net::TcpListener;
use tokio::signal::unix::{Signal, SignalKind, signal};

fn main() -> ExitCode {
    let settings = match Settings::from_env() {
        Ok(settings) => settings,
        Err(error) => {
            eprintln!("configuration error: {error}");
            return ExitCode::FAILURE;
        }
    };
    if let Err(error) = log_lines::init(settings.log_level) {
        eprintln!("logging error: {error}");
        return ExitCode::FAILURE;
    }
    match run(settings) {
        Ok(Ending::Complete) => ExitCode::SUCCESS,
        Ok(Ending::TimeUp | Ending::AskedAgain) => ExitCode::from(CUT_OFF_EXIT_CODE),
        Err(error) => {
            tracing::error!(%error, "the media server cannot run");
            ExitCode::FAILURE
        }
    }
}

fn run(settings: Settings) -> Result<Ending, Box<dyn Error>> {
    let Settings {
        signal: address,
        host,
        shell,
        ..
    } = settings;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let Started {
        handle,
        events,
        thread,
    } = start(host)?;
    let ending = runtime.block_on(async {
        let listener = TcpListener::bind(address).await?;
        let mut terminate = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        let serving = serve(listener, handle.clone(), events, shell);
        tracing::info!(port = address.port(), "the media server is running");
        asked(&mut terminate, &mut interrupt).await;
        tracing::info!("the media server is going away");
        let again = asked(&mut terminate, &mut interrupt);
        Ok::<_, std::io::Error>(end(serving, handle, thread, again).await)
    })?;
    // Whatever still runs after a shutdown that was cut off must not hold the process.
    runtime.shutdown_background();
    Ok(ending)
}

/// Ends when somebody asks the process to end.
async fn asked(terminate: &mut Signal, interrupt: &mut Signal) {
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
    }
}
