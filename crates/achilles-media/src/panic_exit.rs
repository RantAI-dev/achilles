//! A panic on the engine thread ends the process.
//!
//! One engine holds every room, and after a panic nobody knows its state. tokio would keep a
//! panic of a spawned task in a handle nobody reads, and the loop that died would leave an engine
//! that takes no packets and says nothing. So the process stops and its supervisor starts it
//! again; clients then reconnect in full.
//!
//! The hook runs before the stack unwinds, on the panicking thread, so it also sees panics in
//! tasks this crate did not spawn itself, such as the loops of the engine. It logs where the
//! panic happened and never the message: a message can hold names or session descriptions.

use std::cell::Cell;
use std::panic::PanicHookInfo;
use std::sync::Once;

/// The exit code after a panic on the engine thread (`EX_SOFTWARE` of sysexits.h).
pub const PANIC_EXIT_CODE: i32 = 70;

thread_local! {
    static ENGINE_THREAD: Cell<bool> = const { Cell::new(false) };
}

static HOOK: Once = Once::new();

/// Marks the calling thread as an engine thread. The first call installs the hook, in front of
/// the one that was there: panics on other threads still reach that one.
pub(crate) fn watch_this_thread() {
    HOOK.call_once(|| {
        let earlier = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if on_engine_thread() {
                stop_the_process(info);
            }
            earlier(info);
        }));
    });
    ENGINE_THREAD.with(|flag| flag.set(true));
}

fn on_engine_thread() -> bool {
    // No value any more means the thread is ending, and then the engine is gone already.
    ENGINE_THREAD.try_with(Cell::get).unwrap_or(false)
}

fn stop_the_process(info: &PanicHookInfo<'_>) -> ! {
    let (file, line, column) = match info.location() {
        Some(at) => (at.file(), at.line(), at.column()),
        None => ("unknown", 0, 0),
    };
    tracing::error!(
        file,
        line,
        column,
        "media engine panicked, the process stops"
    );
    std::process::exit(PANIC_EXIT_CODE)
}
