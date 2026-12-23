//! Yjs v1 relative position anchor validation and base64 encoding.
//! The server reads the numbers itself, so no hostile byte reaches `yrs`, which panics or wraps on
//! overlong varints. apps/web/src/demo/docCommentAnchor.ts holds the same bounds.

use achilles_core::error::FieldError;
use base64ct::{Base64, Encoding};

/// Maximum decoded byte length of one Yjs relative position anchor.
pub const MAX_ANCHOR_BYTES: usize = 128;
/// Yjs client ids are below 2^53.
const CLIENT_ID_LIMIT: u64 = 1 << 53;
/// The longest spelling of a client id, and of a clock.
const MAX_CLIENT_BYTES: u32 = 8;
const MAX_CLOCK_BYTES: u32 = 5;

fn anchor_error(field: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: "Anchor position must be a valid Yjs relative position naming an item.".to_owned(),
    }
}

/// Takes one unsigned varint of at most `max_bytes` (no more than 8) from the front of `bytes`.
fn take_uint(bytes: &mut &[u8], max_bytes: u32) -> Option<u64> {
    let mut value = 0;
    for index in 0..max_bytes {
        let (&byte, rest) = bytes.split_first()?;
        *bytes = rest;
        value |= u64::from(byte & 0x7f) << (7 * index);
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

/// Whether `bytes` is exactly one signed varint in the `i8` range, in at most two bytes.
fn is_assoc(bytes: &[u8]) -> bool {
    let (first, high) = match *bytes {
        [first] if first < 0x80 => (first, 0),
        [first, last] if first >= 0x80 && last < 0x80 => (first, u16::from(last) << 6),
        _ => return false,
    };
    let magnitude = u16::from(first & 0x3f) | high;
    magnitude <= if first & 0x40 == 0 { 127 } else { 128 }
}

/// Whether `bytes` is one position that names an item: the byte 0, the client id, the clock, the
/// assoc, and nothing after it. A position that names a type or the root has another first byte.
fn names_an_item(bytes: &[u8]) -> bool {
    let Some((&0, mut rest)) = bytes.split_first() else {
        return false;
    };
    take_uint(&mut rest, MAX_CLIENT_BYTES).is_some_and(|client| client < CLIENT_ID_LIMIT)
        && take_uint(&mut rest, MAX_CLOCK_BYTES).is_some_and(|clock| u32::try_from(clock).is_ok())
        && is_assoc(rest)
}

/// Decodes and validates one base64-encoded Yjs v1 relative position.
/// Refuses non-base64, empty or >128-byte payloads, numbers out of their bounds, trailing bytes,
/// and positions that name a type or root instead of an item.
pub fn decode_anchor_end(raw: &str, field: &str) -> Result<Vec<u8>, FieldError> {
    let bytes = Base64::decode_vec(raw).map_err(|_| anchor_error(field))?;
    if bytes.len() > MAX_ANCHOR_BYTES || !names_an_item(&bytes) {
        return Err(anchor_error(field));
    }
    Ok(bytes)
}

/// Encodes stored anchor bytes back to padded base64.
#[must_use]
pub fn encode_anchor_bytes(bytes: &[u8]) -> String {
    Base64::encode_string(bytes)
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use super::*;
    use yrs::updates::encoder::{Encode, Encoder, EncoderV1};
    use yrs::{
        Assoc, ClientID, Doc, ID, IndexScope, StickyIndex, Transact, XmlElementPrelim, XmlFragment,
        XmlTextPrelim,
    };

    fn encode_sticky(sticky: &StickyIndex) -> String {
        let mut encoder = EncoderV1::new();
        sticky.encode(&mut encoder);
        Base64::encode_string(&encoder.to_vec())
    }

    #[test]
    fn valid_relative_positions_with_both_assocs_round_trip() {
        let after = StickyIndex::from_id(ID::new(ClientID::new(1), 0), Assoc::After);
        let before =
            StickyIndex::from_id(ID::new(ClientID::new(4_294_967_295), 5000), Assoc::Before);
        for sticky in [after, before] {
            let encoded = encode_sticky(&sticky);
            let decoded = decode_anchor_end(&encoded, "/anchor/start").unwrap();
            assert_eq!(encode_anchor_bytes(&decoded), encoded);
        }
    }

    #[test]
    fn refuses_empty_invalid_base64_and_over_length() {
        assert_eq!(
            decode_anchor_end("", "/anchor/start").unwrap_err().field,
            "/anchor/start"
        );
        assert!(decode_anchor_end("!!!", "/anchor/end").is_err());
        // Unpadded base64
        assert!(decode_anchor_end("AAEAAA", "/anchor/start").is_err());
        // 129 bytes of zero-padded valid item
        let mut over = vec![0u8; 129];
        over[1] = 1;
        assert!(decode_anchor_end(&Base64::encode_string(&over), "/anchor/start").is_err());
    }

    #[test]
    fn refuses_trailing_bytes_and_truncated_or_unknown_tags() {
        let valid = Base64::decode_vec("AAEAAA==").unwrap();
        let mut with_trailing = valid.clone();
        with_trailing.push(0);
        assert!(decode_anchor_end(&Base64::encode_string(&with_trailing), "/anchor/end").is_err());

        for cut in 1..valid.len() {
            assert!(
                decode_anchor_end(&Base64::encode_string(&valid[..cut]), "/anchor/start").is_err(),
                "cut at {cut}"
            );
        }
        for tag in 3u8..=255 {
            let bytes = [tag, 0, 0, 0];
            assert!(
                decode_anchor_end(&Base64::encode_string(&bytes), "/anchor/start").is_err(),
                "tag {tag}"
            );
        }
    }

    #[test]
    fn refuses_root_and_nested_positions_that_name_no_item() {
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("default");
        let para_id = {
            let mut txn = doc.transact_mut();
            let p = frag.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            p.insert(&mut txn, 0, XmlTextPrelim::new("hi"));
            AsRef::<yrs::branch::Branch>::as_ref(&p).id()
        };
        let root_pos = StickyIndex::new(IndexScope::Root("default".into()), Assoc::After);
        assert!(decode_anchor_end(&encode_sticky(&root_pos), "/anchor/end").is_err());

        if let yrs::branch::BranchID::Nested(id) = para_id {
            let nested_pos = StickyIndex::new(IndexScope::Nested(id), Assoc::Before);
            assert!(decode_anchor_end(&encode_sticky(&nested_pos), "/anchor/start").is_err());
        } else {
            panic!("expected nested branch id");
        }
    }

    #[test]
    fn hostile_varints_and_lengths_never_panic() {
        let cases: &[&[u8]] = &[
            &[0],
            &[0, 0xff],
            &[
                0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
            ],
            &[
                0, 1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
            ],
            &[0, 1, 0, 0xff, 0xff, 0xff],
            &[1, 0xff, 0xff, 0xff, 0xff, 0x0f],
            &[1, 5, 0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0],
            &[2, 0xff, 0xff],
            &[0x80; 128],
            &[0xff; 128],
        ];
        for bytes in cases {
            let encoded = Base64::encode_string(bytes);
            assert!(decode_anchor_end(&encoded, "/anchor/start").is_err());
        }
    }

    #[test]
    fn overlong_and_wrapping_varints_are_refused() {
        for raw in [
            "AAEAgICAgICAgICAgAA=",
            "AAEAwICAgICAgICAAg==",
            "gICAgBABAAA=",
            "AAEAgICAgICAgICABA==",
            // A clock whose fifth byte has bits past 32.
            "AAH/////fwA=",
        ] {
            assert!(decode_anchor_end(raw, "/anchor/start").is_err(), "{raw}");
        }
    }

    #[test]
    fn every_string_of_one_to_three_bytes_never_panics() {
        let mut accepted = 0;
        for length in 1..=3 {
            for value in 0..1_u32 << (8 * length) {
                accepted += u32::from(names_an_item(&value.to_le_bytes()[..length]));
            }
        }
        // No four fields fit in three bytes.
        assert_eq!(accepted, 0);
    }

    /// Xorshift64: seeded, so a failure repeats.
    fn next(state: &mut u64) -> usize {
        *state ^= *state << 13;
        *state ^= *state >> 7;
        *state ^= *state << 17;
        usize::try_from(*state >> 32).unwrap()
    }

    #[test]
    fn seeded_random_strings_never_panic() {
        // The bytes that start or stretch a varint, so most strings get past the tag.
        const LIKELY: [u8; 7] = [0x00, 0x01, 0x02, 0x40, 0x80, 0xc0, 0xff];
        let mut state = 0x9e37_79b9_7f4a_7c15;
        for _ in 0..20_000 {
            let longest = if next(&mut state).is_multiple_of(2) {
                24
            } else {
                128
            };
            let length = 1 + next(&mut state) % longest;
            let mut bytes: Vec<u8> = (0..length)
                .map(|_| match next(&mut state) % 4 {
                    0 => u8::try_from(next(&mut state) % 256).unwrap(),
                    _ => LIKELY[next(&mut state) % LIKELY.len()],
                })
                .collect();
            if next(&mut state).is_multiple_of(2) {
                bytes[0] = 0;
            }
            let _ = decode_anchor_end(&Base64::encode_string(&bytes), "/anchor/start");
        }
    }
}
