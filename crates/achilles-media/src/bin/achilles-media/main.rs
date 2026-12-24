//! The media server: the engine on its thread, and the signalling for the clients.

mod log_lines;

use std::error::Error;
use std::process::ExitCode;

use achilles_media::shell::{serve, settings::Settings};
use achilles_media::{Started, start};
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};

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
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "the media server cannot run");
            ExitCode::FAILURE
        }
    }
}

fn run(settings: Settings) -> Result<(), Box<dyn Error>> {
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
    runtime.block_on(async {
        let listener = TcpListener::bind(address).await?;
        let mut terminate = signal(SignalKind::terminate())?;
        let serving = serve(listener, handle.clone(), events, shell);
        tracing::info!(port = address.port(), "the media server is running");
        tokio::select! {
            _ = terminate.recv() => {}
            interrupted = tokio::signal::ctrl_c() => interrupted?,
        }
        tracing::info!("the media server is going away");
        // The clients first, while the engine can still say what it has to say to them.
        let outgoing = serving.stop().await;
        handle.shutdown().await;
        outgoing.finish().await;
        Ok::<_, std::io::Error>(())
    })?;
    // The engine thread has taken its last command and ends by itself.
    thread.join();
    Ok(())
}
