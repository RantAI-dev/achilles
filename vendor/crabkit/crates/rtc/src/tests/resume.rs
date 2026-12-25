//! What a client finds when it comes back with a new signal connection.

use str0m::media::MediaKind::Audio;

use super::wire::{DEWI, MAYA, ROOM, UP, hears, nets, resume, s};

/// Somebody starts to publish while Maya has no signal connection, so the offer for it does not
/// reach her. Her media goes on all the time.
#[test]
fn an_offer_that_was_not_read_comes_again_after_a_resume() {
    for mut net in nets() {
        net.clients[MAYA].is_mute = true;
        let raka = net.join(ROOM, "raka");
        net.publish(raka, Audio);
        net.talk(s(2.0));
        resume(&mut net);
        net.talk(s(3.0));
        // only Raka speaks
        net.cut(DEWI, &[UP], true);
        net.pass(s(0.5));
        let since = net.now;
        net.talk(s(2.0));
        assert!(hears(&net, MAYA, since)[0], "Raka is not heard");
    }
}
