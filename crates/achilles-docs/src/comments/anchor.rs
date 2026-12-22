//! Yjs v1 relative position anchor validation and base64 encoding.
//! Never panics on hostile bytes, refuses trailing bytes, and refuses positions
//! that name only a type or root rather than an item.

use achilles_core::error::FieldError;
use base64ct::{Base64, Encoding};
use yrs::encoding::read::Read as _;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::{IndexScope, StickyIndex};

/// Maximum decoded byte length of one Yjs relative position anchor.
pub const MAX_ANCHOR_BYTES: usize = 128;
/// `yrs::ClientID` reserves the top 11 bits (`debug_assert!(value & (u64::MAX << 53) == 0)`).
const CLIENT_ID_HIGH_MASK: u64 = u64::MAX << 53;

fn anchor_error(field: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: "Anchor position must be a valid Yjs relative position naming an item.".to_owned(),
    }
}

/// Decodes and validates one base64-encoded Yjs v1 relative position.
/// Refuses non-base64, empty or >128-byte payloads, malformed encodings, trailing bytes,
/// and positions that name a type or root instead of an item.
pub fn decode_anchor_end(raw: &str, field: &str) -> Result<Vec<u8>, FieldError> {
    let bytes = Base64::decode_vec(raw).map_err(|_| anchor_error(field))?;
    if bytes.is_empty() || bytes.len() > MAX_ANCHOR_BYTES {
        return Err(anchor_error(field));
    }
    // Pre-screen tag and 53-bit client id before calling `StickyIndex::decode`, because
    // `yrs::ClientID::new` debug-asserts `client < 2^53` and would panic on hostile varints.
    {
        let mut pre = DecoderV1::from(bytes.as_slice());
        let tag: u8 = pre.read_var().map_err(|_| anchor_error(field))?;
        if tag != 0 {
            return Err(anchor_error(field));
        }
        let client: u64 = pre.read_var().map_err(|_| anchor_error(field))?;
        if client & CLIENT_ID_HIGH_MASK != 0 {
            return Err(anchor_error(field));
        }
    }
    let mut decoder = DecoderV1::from(bytes.as_slice());
    let sticky = StickyIndex::decode(&mut decoder).map_err(|_| anchor_error(field))?;
    let trailing = decoder.read_to_end().map_err(|_| anchor_error(field))?;
    if !trailing.is_empty() {
        return Err(anchor_error(field));
    }
    if !matches!(sticky.scope(), IndexScope::Relative(_)) {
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
    use yrs::{Assoc, ClientID, Doc, ID, Transact, XmlElementPrelim, XmlFragment, XmlTextPrelim};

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
}
