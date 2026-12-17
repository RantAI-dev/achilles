#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the document socket's binary frames and close codes (W4-3 PR B, plan items 9
//! and 10). Written before the build; do not edit to make a test pass.

mod support;

use achilles_collab::access::DocRole;
use achilles_collab::protocol::{
    CLOSE_FORBIDDEN, CLOSE_GOING_AWAY, CLOSE_INVALID_FRAME, CLOSE_MESSAGE_TOO_BIG,
    CLOSE_RATE_LIMITED, CLOSE_STALE_GENERATION, CLOSE_TIMEOUT, CLOSE_TRY_AGAIN_LATER,
    CLOSE_UNAUTHORIZED, ClientFrame, ErrorBody, FrameError, ServerFrame, TAG_ACK, TAG_AWARENESS,
    TAG_ERROR, TAG_HELLO, TAG_SYNC, TAG_UPDATE, decode_client_frame, decode_server_frame,
    encode_client_frame, encode_server_frame, encode_varuint, read_varuint,
};

#[test]
fn varuints_are_seven_bit_groups_low_bits_first_with_the_high_bit_as_continuation() {
    assert_eq!(encode_varuint(0), vec![0x00]);
    assert_eq!(encode_varuint(127), vec![0x7F]);
    assert_eq!(encode_varuint(128), vec![0x80, 0x01]);
    assert_eq!(encode_varuint(300), vec![0xAC, 0x02]);
}

#[test]
fn read_varuint_returns_the_value_and_the_bytes_it_took() {
    assert_eq!(read_varuint(&[0xAC, 0x02, 0xFF]), Ok((300, 2)));
    assert_eq!(read_varuint(&[0x05]), Ok((5, 1)));
}

#[test]
fn read_varuint_refuses_a_varint_that_stops_before_its_last_byte() {
    assert_eq!(read_varuint(&[0x80]), Err(FrameError::Truncated));
    assert!(read_varuint(&[]).is_err());
}

#[test]
fn every_u64_survives_a_varuint_round_trip() {
    for value in [
        0,
        1,
        127,
        128,
        16_383,
        16_384,
        u64::from(u32::MAX),
        u64::MAX,
    ] {
        let bytes = encode_varuint(value);
        assert_eq!(read_varuint(&bytes), Ok((value, bytes.len())));
    }
}

#[test]
fn the_frame_tags_are_the_plan_numbers() {
    assert_eq!(
        [
            TAG_HELLO,
            TAG_SYNC,
            TAG_UPDATE,
            TAG_ACK,
            TAG_AWARENESS,
            TAG_ERROR
        ],
        [0x01, 0x02, 0x03, 0x04, 0x05, 0x06]
    );
}

#[test]
fn the_close_codes_are_the_plan_numbers() {
    assert_eq!(CLOSE_GOING_AWAY, 1001);
    assert_eq!(CLOSE_MESSAGE_TOO_BIG, 1009);
    assert_eq!(CLOSE_TRY_AGAIN_LATER, 1013);
    assert_eq!(CLOSE_INVALID_FRAME, 4400);
    assert_eq!(CLOSE_UNAUTHORIZED, 4401);
    assert_eq!(CLOSE_FORBIDDEN, 4403);
    assert_eq!(CLOSE_TIMEOUT, 4408);
    assert_eq!(CLOSE_STALE_GENERATION, 4409);
    assert_eq!(CLOSE_RATE_LIMITED, 4429);
}

#[test]
fn hello_is_the_tag_then_the_generation_then_the_state_vector() {
    let bytes = encode_client_frame(&ClientFrame::Hello {
        generation: 1,
        state_vector: vec![0x00],
    });
    assert_eq!(bytes, vec![TAG_HELLO, 0x01, 0x00]);
}

#[test]
fn the_state_vector_of_a_hello_runs_to_the_end_of_the_frame() {
    let decoded = decode_client_frame(&[TAG_HELLO, 0x01, 0x09, 0x08, 0x07]);
    assert_eq!(
        decoded,
        Ok(ClientFrame::Hello {
            generation: 1,
            state_vector: vec![0x09, 0x08, 0x07],
        })
    );
}

#[test]
fn update_is_the_tag_then_a_varuint_generation_then_the_update_bytes() {
    let bytes = encode_client_frame(&ClientFrame::Update {
        generation: 300,
        update: vec![0x09, 0x08],
    });
    assert_eq!(bytes, vec![TAG_UPDATE, 0xAC, 0x02, 0x09, 0x08]);
}

#[test]
fn awareness_is_the_tag_then_the_json_bytes_unchanged() {
    let json = br#"{"cursor":3}"#.to_vec();
    let bytes = encode_client_frame(&ClientFrame::Awareness { json: json.clone() });
    assert_eq!(bytes, [vec![TAG_AWARENESS], json].concat());
}

#[test]
fn every_client_frame_round_trips() {
    let frames = [
        ClientFrame::Hello {
            generation: 7,
            state_vector: vec![0x01, 0x02, 0x03],
        },
        ClientFrame::Update {
            generation: 7,
            update: vec![0xAA, 0xBB],
        },
        ClientFrame::Awareness {
            json: br#"{"a":1}"#.to_vec(),
        },
    ];
    for frame in frames {
        assert_eq!(decode_client_frame(&encode_client_frame(&frame)), Ok(frame));
    }
}

#[test]
fn an_empty_frame_is_refused() {
    assert_eq!(decode_client_frame(&[]), Err(FrameError::Empty));
}

#[test]
fn a_tag_that_is_not_a_client_tag_is_an_unknown_tag() {
    assert_eq!(
        decode_client_frame(&[0x7F]),
        Err(FrameError::UnknownTag(0x7F))
    );
    assert_eq!(
        decode_client_frame(&[TAG_ACK, 0x01, 0x01]),
        Err(FrameError::UnknownTag(TAG_ACK))
    );
}

#[test]
fn a_hello_without_its_generation_is_truncated() {
    assert_eq!(
        decode_client_frame(&[TAG_HELLO]),
        Err(FrameError::Truncated)
    );
}

#[test]
fn sync_is_the_tag_generation_role_then_length_prefixed_state_vector_and_diff() {
    let bytes = encode_server_frame(&ServerFrame::Sync {
        generation: 1,
        role: DocRole::Editor,
        state_vector: vec![0x11, 0x22, 0x33],
        diff: vec![0x44, 0x55],
    });
    assert_eq!(
        bytes,
        vec![TAG_SYNC, 0x01, 0x02, 0x03, 0x11, 0x22, 0x33, 0x44, 0x55]
    );
}

#[test]
fn the_role_byte_is_viewer_zero_commenter_one_editor_two() {
    for (role, byte) in [
        (DocRole::Viewer, 0),
        (DocRole::Commenter, 1),
        (DocRole::Editor, 2),
    ] {
        let bytes = encode_server_frame(&ServerFrame::Sync {
            generation: 1,
            role,
            state_vector: Vec::new(),
            diff: Vec::new(),
        });
        assert_eq!(bytes[2], byte, "role {role:?}");
    }
}

#[test]
fn an_unknown_role_byte_is_refused() {
    assert_eq!(
        decode_server_frame(&[TAG_SYNC, 0x01, 0x03, 0x00]),
        Err(FrameError::UnknownRole(3))
    );
}

#[test]
fn ack_update_and_awareness_frames_round_trip() {
    let frames = [
        ServerFrame::Ack {
            generation: 1,
            seq: 7,
        },
        ServerFrame::Update {
            generation: 1,
            update: vec![0x01, 0x02],
        },
        ServerFrame::Awareness {
            json: br#"{"connId":"x"}"#.to_vec(),
        },
    ];
    for frame in frames {
        assert_eq!(decode_server_frame(&encode_server_frame(&frame)), Ok(frame));
    }
}

#[test]
fn the_ack_is_the_tag_then_generation_then_seq() {
    let bytes = encode_server_frame(&ServerFrame::Ack {
        generation: 1,
        seq: 7,
    });
    assert_eq!(bytes, vec![TAG_ACK, 0x01, 0x07]);
}

#[test]
fn an_error_frame_carries_a_json_object_with_its_code() {
    let bytes = encode_server_frame(&ServerFrame::Error {
        code: "state_refetch".to_owned(),
    });
    assert_eq!(bytes[0], TAG_ERROR);
    let body: ErrorBody = serde_json::from_slice(&bytes[1..]).expect("the body is JSON");
    assert_eq!(body.code, "state_refetch");
}

#[test]
fn an_error_frame_whose_body_is_not_the_expected_json_is_refused() {
    assert_eq!(
        decode_server_frame(&[TAG_ERROR, b'n', b'o', b'p', b'e']),
        Err(FrameError::MalformedError)
    );
}
