/// Whether the page keeps microphone, camera and screen share off after a cut in the connection
/// until it has asked the server again: true wherever a recording could capture a person who has
/// not answered yet.
pub(super) const fn hold_devices_after_reconnect(
    recording_switched_on: bool,
    has_active_recording: bool,
) -> bool {
    recording_switched_on || has_active_recording
}
