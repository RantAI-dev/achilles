//! One message of a client: what it is, whether it is within the limits, and what of it goes on
//! to the engine.
//!
//! The sizes are taken from the encoded bytes, before anything is decoded. Decoding can make a
//! message many times larger, so it comes last.

use std::collections::HashMap;

use crabkit_proto as pb;
use crabkit_proto::Message as _;
use crabkit_proto::prost::encoding::{WireType, decode_key, decode_varint};
use pb::signal_request::Message as Req;

use super::limits::ShellLimits;

/// Why a message ends its connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Unacceptable {
    Malformed,
    Message,
    Description,
    Candidate,
    Track,
    Name,
    Metadata,
    Attributes,
}

impl Unacceptable {
    /// What the client is told.
    pub(crate) const fn reason(self) -> &'static str {
        match self {
            Self::Malformed => "malformed message",
            Self::Message => "message too large",
            Self::Description => "session description too large",
            Self::Candidate => "ICE candidate too large",
            Self::Track => "track request too large",
            Self::Name => "name too long",
            Self::Metadata => "metadata too large",
            Self::Attributes => "attributes too large",
        }
    }
}

/// The kinds of message with their numbers in the protocol.
mod kind {
    pub(super) const OFFER: u32 = 1;
    pub(super) const ANSWER: u32 = 2;
    pub(super) const TRICKLE: u32 = 3;
    pub(super) const ADD_TRACK: u32 = 4;
    pub(super) const SYNC_STATE: u32 = 12;
    pub(super) const SIMULATE: u32 = 13;
    pub(super) const PING: u32 = 14;
    /// What goes to the engine. Not in the list: requests for data tracks and stored data, which
    /// the engine has switched off, and whatever a newer client may know that we do not. Those
    /// are ignored.
    pub(super) const PASSED_ON: [u32; 16] = [
        OFFER, ANSWER, TRICKLE, ADD_TRACK, 5, 6, 7, 8, 10, 11, SYNC_STATE, PING, 15, 16, 17, 18,
    ];
}

/// The fields of `SyncState` and `SessionDescription` that hold a session description.
const SYNC_STATE_ANSWER: u32 = 1;
const SYNC_STATE_OFFER: u32 = 5;
const DESCRIPTION_SDP: u32 = 2;

/// Reads a message. `None` for one that is of no use here. `simulate` lets the scenarios through
/// that tests ask for.
pub(crate) fn read(
    frame: &[u8],
    limits: &ShellLimits,
    simulate: bool,
) -> Result<Option<pb::SignalRequest>, Unacceptable> {
    let mut rest = frame;
    let Some(field) = next_field(&mut rest)? else {
        return Ok(None);
    };
    // One frame is one message. A second one would hide behind the size of the first.
    if !rest.is_empty() {
        return Err(Unacceptable::Malformed);
    }
    let wanted =
        kind::PASSED_ON.contains(&field.number) || (simulate && field.number == kind::SIMULATE);
    let descriptions = match field.number {
        kind::OFFER | kind::ANSWER => description(field.body, limits)?,
        kind::SYNC_STATE => sync_state(field.body, limits)?,
        kind::ADD_TRACK if field.body.len() > limits.track => return Err(Unacceptable::Track),
        _ => 0,
    };
    if frame.len().saturating_sub(descriptions) > limits.message {
        return Err(Unacceptable::Message);
    }
    if !wanted {
        return Ok(None);
    }
    let request = pb::SignalRequest::decode(frame).map_err(|_| Unacceptable::Malformed)?;
    match &request.message {
        Some(Req::Trickle(trickle)) if trickle.candidate_init.len() > limits.candidate => {
            return Err(Unacceptable::Candidate);
        }
        Some(Req::UpdateMetadata(update)) => {
            participant(&update.name, &update.metadata, &update.attributes, limits)?;
        }
        _ => {}
    }
    Ok(Some(request))
}

/// Checks what a participant says about itself.
pub(crate) fn participant(
    name: &str,
    metadata: &str,
    attributes: &HashMap<String, String>,
    limits: &ShellLimits,
) -> Result<(), Unacceptable> {
    let size: usize = attributes.iter().map(|(k, v)| k.len() + v.len()).sum();
    if name.len() > limits.name {
        Err(Unacceptable::Name)
    } else if metadata.len() > limits.metadata {
        Err(Unacceptable::Metadata)
    } else if size > limits.attributes {
        Err(Unacceptable::Attributes)
    } else {
        Ok(())
    }
}

/// Bytes of the SDP in an encoded `SessionDescription`.
fn description(mut body: &[u8], limits: &ShellLimits) -> Result<usize, Unacceptable> {
    let mut sdp = 0;
    while let Some(field) = next_field(&mut body)? {
        if field.number == DESCRIPTION_SDP {
            sdp += field.body.len();
        }
    }
    if sdp > limits.description {
        return Err(Unacceptable::Description);
    }
    Ok(sdp)
}

/// Bytes of the SDP in both descriptions of an encoded `SyncState`.
fn sync_state(mut body: &[u8], limits: &ShellLimits) -> Result<usize, Unacceptable> {
    let mut both = 0;
    while let Some(field) = next_field(&mut body)? {
        if matches!(field.number, SYNC_STATE_ANSWER | SYNC_STATE_OFFER) {
            both += description(field.body, limits)?;
        }
    }
    Ok(both)
}

struct Field<'a> {
    number: u32,
    /// Empty for a field that is a number.
    body: &'a [u8],
}

/// Takes the next field of an encoded message from `rest`.
fn next_field<'a>(rest: &mut &'a [u8]) -> Result<Option<Field<'a>>, Unacceptable> {
    if rest.is_empty() {
        return Ok(None);
    }
    let malformed = |_| Unacceptable::Malformed;
    let (number, wire) = decode_key(rest).map_err(malformed)?;
    let length = match wire {
        WireType::Varint => {
            decode_varint(rest).map_err(malformed)?;
            return Ok(Some(Field { number, body: &[] }));
        }
        WireType::ThirtyTwoBit => 4,
        WireType::SixtyFourBit => 8,
        WireType::LengthDelimited => {
            let length = decode_varint(rest).map_err(malformed)?;
            usize::try_from(length).map_err(|_| Unacceptable::Malformed)?
        }
        // Not used by the protocol.
        WireType::StartGroup | WireType::EndGroup => return Err(Unacceptable::Malformed),
    };
    let (body, after) = rest
        .split_at_checked(length)
        .ok_or(Unacceptable::Malformed)?;
    *rest = after;
    Ok(Some(Field { number, body }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
    #![allow(clippy::panic, reason = "tests")]

    use super::*;

    fn encoded(message: Req) -> Vec<u8> {
        pb::SignalRequest {
            message: Some(message),
        }
        .encode_to_vec()
    }

    fn sdp(size: usize) -> pb::SessionDescription {
        pb::SessionDescription {
            r#type: "offer".into(),
            sdp: "v".repeat(size),
            ..Default::default()
        }
    }

    fn check(message: Req) -> Result<Option<pb::SignalRequest>, Unacceptable> {
        read(&encoded(message), &ShellLimits::default(), false)
    }

    /// `make` builds a message of a size. The limit passes and one more does not.
    fn has_limit(limit: usize, why: Unacceptable, make: impl Fn(usize) -> Req) {
        let passed = check(make(limit)).unwrap_or_else(|other| panic!("{why:?}: {other:?}"));
        assert_eq!(passed.unwrap().message, Some(make(limit)), "{why:?}");
        assert_eq!(check(make(limit + 1)), Err(why));
    }

    #[test]
    fn each_part_of_a_message_has_its_limit() {
        let limits = ShellLimits::default();
        has_limit(limits.description, Unacceptable::Description, |size| {
            Req::Offer(sdp(size))
        });
        has_limit(limits.description, Unacceptable::Description, |size| {
            Req::Answer(sdp(size))
        });
        has_limit(limits.description, Unacceptable::Description, |size| {
            Req::SyncState(pb::SyncState {
                answer: Some(sdp(limits.description)),
                offer: Some(sdp(size)),
                ..Default::default()
            })
        });
        has_limit(limits.candidate, Unacceptable::Candidate, |size| {
            Req::Trickle(pb::TrickleRequest {
                candidate_init: "c".repeat(size),
                ..Default::default()
            })
        });
        let update = |name: usize, metadata: usize, value: usize| {
            Req::UpdateMetadata(pb::UpdateParticipantMetadata {
                name: "n".repeat(name),
                metadata: "m".repeat(metadata),
                attributes: [("role".to_owned(), "v".repeat(value))].into(),
                ..Default::default()
            })
        };
        has_limit(limits.name, Unacceptable::Name, |size| update(size, 1, 1));
        has_limit(limits.metadata, Unacceptable::Metadata, |size| {
            update(1, size, 1)
        });
        has_limit(limits.attributes - 4, Unacceptable::Attributes, |size| {
            update(1, 1, size)
        });
    }

    #[test]
    fn a_track_request_has_a_limit_of_its_own() {
        let track = |size: usize| {
            Req::AddTrack(pb::AddTrackRequest {
                cid: "c".repeat(size),
                ..Default::default()
            })
        };
        assert!(check(track(1000)).unwrap().is_some());
        let over = ShellLimits::default().track;
        assert_eq!(check(track(over)), Err(Unacceptable::Track));
    }

    /// What is not a session description counts against the limit of the message, also when it
    /// comes next to one.
    #[test]
    fn everything_but_the_descriptions_counts_as_message() {
        let limits = ShellLimits::default();
        let ids = |count: usize| vec!["TR_0123456789".to_owned(); count];
        let subscription = |count| {
            Req::Subscription(pb::UpdateSubscription {
                track_sids: ids(count),
                subscribe: true,
                ..Default::default()
            })
        };
        // 15 bytes each on the wire.
        let fits = limits.message / 15 - 10;
        assert!(check(subscription(fits)).unwrap().is_some());
        assert_eq!(check(subscription(fits + 20)), Err(Unacceptable::Message));

        let state = |count| {
            Req::SyncState(pb::SyncState {
                offer: Some(sdp(limits.description)),
                track_sids_disabled: ids(count),
                ..Default::default()
            })
        };
        assert!(check(state(fits)).unwrap().is_some());
        assert_eq!(check(state(fits + 20)), Err(Unacceptable::Message));

        // The ids of an offer belong to the message, not to its SDP.
        let mut offer = sdp(100);
        offer.mid_to_track_id = (0..5000)
            .map(|mid| (mid.to_string(), "TR_0123456789".to_owned()))
            .collect();
        assert_eq!(check(Req::Offer(offer)), Err(Unacceptable::Message));
    }

    #[test]
    fn a_frame_is_one_message() {
        let limits = ShellLimits::default();
        let ping = encoded(Req::Ping(1));
        assert!(read(&ping, &limits, false).unwrap().is_some());
        let two = [ping.clone(), ping.clone()].concat();
        assert_eq!(read(&two, &limits, false), Err(Unacceptable::Malformed));
        assert_eq!(read(&[], &limits, false), Ok(None));
        for broken in [
            &[0xff][..],
            // An offer that says it has more bytes than there are.
            &[0x0a, 0x7f, 0x00],
            &[
                0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
            ],
            // A group, which the protocol does not have.
            &[0x0b, 0x0c],
            // A subscription whose content is no message.
            &[0x32, 0x01, 0xff],
        ] {
            let answer = read(broken, &limits, false);
            assert_eq!(answer, Err(Unacceptable::Malformed), "{broken:?}");
        }
    }

    #[test]
    fn what_is_of_no_use_here_is_ignored() {
        let limits = ShellLimits::default();
        let scenario = encoded(Req::Simulate(pb::SimulateScenario::default()));
        assert_eq!(read(&scenario, &limits, false), Ok(None));
        assert!(read(&scenario, &limits, true).unwrap().is_some());
        let store = Req::StoreDataBlobRequest(pb::StoreDataBlobRequest::default());
        assert_eq!(check(store), Ok(None));
        // Field 100, from a client of the future.
        assert_eq!(read(&[0xa2, 0x06, 0x01, 0x41], &limits, false), Ok(None));
    }
}
