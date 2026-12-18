#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The bounded wire decoder (W4-3): a valid update decodes to blocks and
//! a delete set, and every hostile shape is refused with its own error. Updates are built
//! with the shared test encoder in `support/encoder.rs`, never as pasted hex.

#[path = "support/encoder.rs"]
mod encoder;

use achilles_crdt::{
    Wid, WireBlock, WireBlockKind, WireClient, WireContent, WireError, WireParent, WireTypeRef,
    WireUpdate,
};

use encoder::{AnySpec, BlockSpec, ClientSpec, ContentSpec, RawBlock, UpdateSpec, deep_any_bytes};

fn paragraph_blocks() -> Vec<RawBlock> {
    vec![
        RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        )),
        RawBlock::item(BlockSpec::child((42, 0), ContentSpec::TypeXmlText)),
        RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Text("héllo😀".into()),
        )),
    ]
}

#[test]
fn a_valid_update_decodes_to_blocks_and_a_delete_set() {
    let mut blocks = paragraph_blocks();
    blocks.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Format {
            key: "bold".into(),
            value_json: "{}".into(),
        },
    )));
    blocks.push(RawBlock::item(
        BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(2)])).with_parent_sub("level"),
    ));
    blocks.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Deleted(2),
    )));
    blocks.push(RawBlock::gc(3));
    // Clocks: para 0, xmltext 1, text 2..9 (utf16), format 9, any 10, deleted 11..13, gc 13..16.
    let update = UpdateSpec::one_client(42, 0, blocks).with_deletes(vec![(42, vec![(9, 1)])]);
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    assert_eq!(decoded.clients.len(), 1);
    let entry = &decoded.clients[0];
    assert_eq!(entry.client, 42);
    assert_eq!(entry.start_clock, 0);
    let lens: Vec<u32> = entry.blocks.iter().map(|block| block.len).collect();
    assert_eq!(lens, vec![1, 1, 7, 1, 1, 2, 3]);
    assert_eq!(entry.end_clock(), 16);
    assert!(decoded.clients[0].blocks[6].is_gc());
    assert_eq!(
        decoded.clients[0].blocks[3].item().unwrap().content,
        WireContent::Format {
            key: "bold".into(),
            value_json: "{}".into(),
        }
    );
    match &decoded.clients[0].blocks[3].kind {
        achilles_crdt::WireBlockKind::Item(item) => {
            assert_eq!(item.parent, WireParent::Id(achilles_crdt::Wid::new(42, 1)));
        }
        achilles_crdt::WireBlockKind::Gc => panic!("format block is an item"),
    }
    assert_eq!(decoded.delete_set.len(), 1);
    assert_eq!(decoded.delete_set[0].ranges, vec![9..10]);
}

#[test]
fn string_length_counts_utf16_units() {
    let update = UpdateSpec::one_client(
        7,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("😀".into()),
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    assert_eq!(decoded.clients[0].blocks[0].len, 2);
}

#[test]
fn truncated_and_trailing_bytes_are_refused() {
    let bytes = UpdateSpec::one_client(42, 0, paragraph_blocks()).encode();
    let cut = &bytes[..bytes.len() - 1];
    assert_eq!(WireUpdate::decode(cut), Err(WireError::Truncated));
    let mut trailing = bytes.clone();
    trailing.push(0);
    assert_eq!(WireUpdate::decode(&trailing), Err(WireError::TrailingBytes));
    assert_eq!(WireUpdate::decode(&[]), Err(WireError::Truncated));
}

#[test]
fn an_oversized_client_id_is_refused_wherever_it_appears() {
    // 2^53 is past the largest canonical varuint, so the integer bound refuses it in
    // every position a client id can appear (header, origin, delete set).
    let too_big = 1_u64 << 53;
    let header = UpdateSpec::one_client(too_big, 0, paragraph_blocks());
    assert_eq!(
        WireUpdate::decode(&header.encode()),
        Err(WireError::LengthOverflow)
    );
    // As an origin id.
    let mut blocks = paragraph_blocks();
    blocks.push(RawBlock::item(BlockSpec::inherited(
        (too_big, 0),
        ContentSpec::Text("x".into()),
    )));
    let origin = UpdateSpec::one_client(42, 0, blocks);
    assert_eq!(
        WireUpdate::decode(&origin.encode()),
        Err(WireError::LengthOverflow)
    );
    // In the delete set.
    let deletes = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(too_big, vec![(0, 1)])]);
    assert_eq!(
        WireUpdate::decode(&deletes.encode()),
        Err(WireError::LengthOverflow)
    );
}

#[test]
fn padded_varints_are_refused_in_every_position() {
    // Value 1 in two bytes: only the canonical one-byte form is accepted.
    let count = vec![0x81, 0x00, 0x00];
    assert_eq!(
        WireUpdate::decode(&count),
        Err(WireError::NonCanonicalVarint)
    );
    let client = vec![1, 0, 0xaa, 0x00];
    assert_eq!(
        WireUpdate::decode(&client),
        Err(WireError::NonCanonicalVarint)
    );
    let clock = vec![1, 0, 42, 0x80, 0x00];
    assert_eq!(
        WireUpdate::decode(&clock),
        Err(WireError::NonCanonicalVarint)
    );
    let length = vec![1, 1, 42, 0, 0, 0x81, 0x00];
    assert_eq!(
        WireUpdate::decode(&length),
        Err(WireError::NonCanonicalVarint)
    );
}

#[test]
fn the_largest_allowed_unsigned_integer_passes() {
    let update = UpdateSpec::one_client((1_u64 << 53) - 1, 0, paragraph_blocks());
    assert!(WireUpdate::decode(&update.encode()).is_ok());
}

#[test]
fn hostile_any_integers_are_refused() {
    // (a) magnitude 2^63, (b) a nonzero chunk past the 64-bit shift, (c) the same past 2^62.
    let mut a = vec![125, 0xc0];
    a.extend_from_slice(&[0x80; 8]);
    a.push(0x02);
    let mut b = vec![125];
    b.extend_from_slice(&[0x80; 10]);
    b.push(0x01);
    let mut c = vec![125];
    c.extend_from_slice(&[0x80; 8]);
    c.extend_from_slice(&[0x81, 0x01]);
    for bytes in [a, b, c] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::AnyRaw { count: 1, bytes },
                "default",
            ))],
        );
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::LengthOverflow)
        );
    }
    // Padded signed form of 1.
    let padded = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::AnyRaw {
                count: 1,
                bytes: vec![125, 0x81, 0x00],
            },
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&padded.encode()),
        Err(WireError::NonCanonicalVarint)
    );
}

#[test]
fn signed_integer_bounds_pass_at_the_limit_and_refuse_past_it() {
    let limit = (1_i64 << 53) - 1;
    for value in [limit, -limit] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::Any(vec![AnySpec::Int(value)]),
                "default",
            ))],
        );
        assert!(WireUpdate::decode(&update.encode()).is_ok(), "{value}");
    }
    // -0 stays as it was: one byte, value 0.
    let minus_zero = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::AnyRaw {
                count: 1,
                bytes: vec![125, 0x40],
            },
            "default",
        ))],
    );
    assert!(WireUpdate::decode(&minus_zero.encode()).is_ok());
    for value in [limit + 1, -(limit + 1)] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::Any(vec![AnySpec::Int(value)]),
                "default",
            ))],
        );
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::LengthOverflow),
            "{value}"
        );
    }
}

#[test]
fn unsigned_varint_overflow_arms_are_refused() {
    // Shift 63, chunk 2: the chunk's high bit would fall off the top of the u64, so
    // accepting it would read 5. As the client count it must be refused outright.
    let mut at_shift_63 = vec![0x85];
    at_shift_63.extend_from_slice(&[0x80; 8]);
    at_shift_63.push(0x02);
    assert_eq!(
        WireUpdate::decode(&at_shift_63),
        Err(WireError::LengthOverflow)
    );
    // A nonzero chunk at shift 70, past the 64-bit shift altogether.
    let mut past_shift_64 = vec![0x85];
    past_shift_64.extend_from_slice(&[0x80; 9]);
    past_shift_64.push(0x01);
    assert_eq!(
        WireUpdate::decode(&past_shift_64),
        Err(WireError::LengthOverflow)
    );
}

#[test]
fn signed_varint_overflow_arms_are_refused() {
    // A chunk of 4 at shift 62: only 2 bits remain in the u64, so the rest would
    // be lost and the value would read as 1 instead of being refused.
    let mut lost_bit = vec![125, 0x81];
    lost_bit.extend_from_slice(&[0x80; 8]);
    lost_bit.push(0x04);
    // A nonzero chunk at shift 69, past the 64-bit shift altogether.
    let mut past_shift_64 = vec![125, 0x81];
    past_shift_64.extend_from_slice(&[0x80; 9]);
    past_shift_64.push(0x01);
    for bytes in [lost_bit, past_shift_64] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::AnyRaw { count: 1, bytes },
                "default",
            ))],
        );
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::LengthOverflow)
        );
    }
}

#[test]
fn values_past_u32_are_refused_not_truncated() {
    let two_pow_32 = 1_u64 << 32;
    // A start clock of 2^32 cannot ride in a u32 clock field.
    let mut clock = Vec::new();
    encoder::write_var_u64(&mut clock, 1);
    encoder::write_var_u64(&mut clock, 0);
    encoder::write_var_u64(&mut clock, 42);
    encoder::write_var_u64(&mut clock, two_pow_32);
    encoder::write_var_u64(&mut clock, 0);
    assert_eq!(WireUpdate::decode(&clock), Err(WireError::LengthOverflow));
    // A GC block length of 2^32, truncated, would read as an empty block.
    let mut len = Vec::new();
    encoder::write_var_u64(&mut len, 1);
    encoder::write_var_u64(&mut len, 1);
    encoder::write_var_u64(&mut len, 42);
    encoder::write_var_u64(&mut len, 0);
    len.push(0);
    encoder::write_var_u64(&mut len, two_pow_32);
    encoder::write_var_u64(&mut len, 0);
    assert_eq!(WireUpdate::decode(&len), Err(WireError::LengthOverflow));
    // A string length of 2^32, truncated, would read as an empty string.
    let mut text = Vec::new();
    encoder::write_var_u64(&mut text, 1);
    encoder::write_var_u64(&mut text, 1);
    encoder::write_var_u64(&mut text, 42);
    encoder::write_var_u64(&mut text, 0);
    text.push(0x04);
    encoder::write_var_u64(&mut text, 1);
    encoder::write_string(&mut text, "default");
    encoder::write_var_u64(&mut text, two_pow_32);
    encoder::write_var_u64(&mut text, 0);
    assert_eq!(WireUpdate::decode(&text), Err(WireError::LengthOverflow));
    // An Any count of 2^32 must not truncate to a zero-length, accepted block.
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::AnyRaw {
                count: two_pow_32,
                bytes: vec![126],
            },
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&update.encode()),
        Err(WireError::LengthOverflow)
    );
}

#[test]
fn a_start_clock_past_i32_max_with_no_blocks_is_refused() {
    let update = UpdateSpec {
        clients: vec![ClientSpec {
            client: 42,
            start_clock: (i32::MAX as u32) + 1,
            blocks: Vec::new(),
        }],
        deletes: Vec::new(),
    };
    assert_eq!(
        WireUpdate::decode(&update.encode()),
        Err(WireError::ClockOverflow)
    );
    // At the limit with no blocks it is accepted: no block counts offsets against it.
    let at_limit = UpdateSpec {
        clients: vec![ClientSpec {
            client: 42,
            start_clock: i32::MAX as u32,
            blocks: Vec::new(),
        }],
        deletes: Vec::new(),
    };
    assert!(WireUpdate::decode(&at_limit.encode()).is_ok());
}

#[test]
fn a_duplicate_client_is_refused() {
    let entry = ClientSpec {
        client: 42,
        start_clock: 0,
        blocks: vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        ))],
    };
    let update = UpdateSpec {
        clients: vec![entry.clone(), entry],
        deletes: Vec::new(),
    };
    assert_eq!(
        WireUpdate::decode(&update.encode()),
        Err(WireError::DuplicateClient)
    );
    let deletes = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(43, vec![(0, 1)]), (43, vec![(2, 1)])]);
    assert_eq!(
        WireUpdate::decode(&deletes.encode()),
        Err(WireError::DuplicateClient)
    );
}

#[test]
fn empty_blocks_are_refused() {
    for block in [
        RawBlock::gc(0),
        RawBlock::item(BlockSpec::root(ContentSpec::Text(String::new()), "default")),
        RawBlock::item(BlockSpec::root(ContentSpec::Any(Vec::new()), "default")),
        RawBlock::item(BlockSpec::child((42, 0), ContentSpec::Deleted(0))),
    ] {
        let update = UpdateSpec::one_client(42, 0, vec![block]);
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::EmptyBlock)
        );
    }
}

#[test]
fn a_clock_range_past_i32_max_is_refused() {
    let at_limit = UpdateSpec::one_client(
        42,
        i32::MAX as u32,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("x".into()),
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&at_limit.encode()),
        Err(WireError::ClockOverflow)
    );
    let two_pow_31 = UpdateSpec::one_client(
        42,
        1_u32 << 31,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("x".into()),
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&two_pow_31.encode()),
        Err(WireError::ClockOverflow)
    );
}

#[test]
fn clock_ranges_ending_at_i32_max_are_accepted() {
    let max = i32::MAX as u32;
    // A block ending exactly at i32::MAX is inside yrs's i32 clock arithmetic.
    let at_limit = UpdateSpec::one_client(
        42,
        max - 1,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("x".into()),
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&at_limit.encode()).unwrap();
    assert_eq!(decoded.clients[0].end_clock(), max);
    // One clock past the limit is refused.
    let past_limit = UpdateSpec::one_client(
        42,
        max - 1,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("xx".into()),
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&past_limit.encode()),
        Err(WireError::ClockOverflow)
    );
    // A delete range ending exactly at i32::MAX is accepted, one past refused.
    let delete_at_limit = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(42, vec![(max - 1, 1)])]);
    let decoded = WireUpdate::decode(&delete_at_limit.encode()).unwrap();
    assert_eq!(decoded.delete_set[0].ranges, vec![max - 1..max]);
    let delete_past_limit = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(42, vec![(max - 1, 2)])]);
    assert_eq!(
        WireUpdate::decode(&delete_past_limit.encode()),
        Err(WireError::ClockOverflow)
    );
    let delete_starting_at_limit =
        UpdateSpec::one_client(42, 0, paragraph_blocks()).with_deletes(vec![(42, vec![(max, 1)])]);
    assert_eq!(
        WireUpdate::decode(&delete_starting_at_limit.encode()),
        Err(WireError::ClockOverflow)
    );
}

#[test]
fn info_bit_4_and_flagged_gc_or_skip_are_refused() {
    let bit4 = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(
            BlockSpec::root(ContentSpec::Text("x".into()), "default").with_info_extra(0x10),
        )],
    );
    assert_eq!(WireUpdate::decode(&bit4.encode()), Err(WireError::InfoBit4));
    let flagged_gc = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Gc {
            len: 1,
            info_extra: 0x80,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&flagged_gc.encode()),
        Err(WireError::BadGcSkipFlags)
    );
    let flagged_skip = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0x40,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&flagged_skip.encode()),
        Err(WireError::BadGcSkipFlags)
    );
    // A plain Skip is stepped over: it carries no block, so this client has none.
    let skip = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0,
        }],
    );
    let decoded = WireUpdate::decode(&skip.encode()).unwrap();
    assert!(decoded.clients[0].blocks.is_empty());
    assert_eq!(decoded.block_at(Wid::new(42, 0)), None);
}

#[test]
fn a_parent_info_other_than_0_or_1_is_refused() {
    let mut spec = BlockSpec::root(ContentSpec::TypeXmlElement("paragraph".into()), "default");
    spec.parent_info_override = Some(2);
    let update = UpdateSpec::one_client(42, 0, vec![RawBlock::item(spec)]);
    assert_eq!(
        WireUpdate::decode(&update.encode()),
        Err(WireError::BadParentInfo)
    );
}

#[test]
fn parent_sub_flagged_with_an_origin_is_accepted_and_ignored() {
    // Both writers keep the bit set there and write no string; both readers ignore it.
    let mut blocks = paragraph_blocks();
    blocks.push(RawBlock::item(
        BlockSpec::inherited((42, 2), ContentSpec::Text("x".into())).with_parent_sub("lang"),
    ));
    let decoded = WireUpdate::decode(&UpdateSpec::one_client(42, 0, blocks).encode()).unwrap();
    let item = decoded.clients[0].blocks[3].item().unwrap();
    assert_eq!(item.parent, WireParent::Inherited);
    assert_eq!(item.parent_sub, None);
    assert_eq!(item.origin, Some(achilles_crdt::Wid::new(42, 2)));
}

#[test]
fn refused_content_kinds_are_refused() {
    for content in [
        ContentSpec::Json(vec!["1".into()]),
        ContentSpec::Binary(vec![1, 2, 3]),
        ContentSpec::Embed("{}".into()),
        ContentSpec::Doc,
        ContentSpec::Move,
        ContentSpec::RawRef(12),
    ] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(content, "default"))],
        );
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::UnsupportedContent)
        );
    }
}

#[test]
fn other_type_refs_are_reported_and_weak_refs_refused() {
    let map = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeOther(1),
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&map.encode()).unwrap();
    assert_eq!(
        decoded.clients[0].blocks[0].item().unwrap().content,
        WireContent::Type(WireTypeRef::Other(1))
    );
    let weak = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeOther(7),
            "default",
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&weak.encode()),
        Err(WireError::UnsupportedTypeRef)
    );
    // Array, Text and XmlFragment refs are still reported as data.
    for tag in [0_u8, 2, 4] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::TypeOther(tag),
                "default",
            ))],
        );
        let decoded = WireUpdate::decode(&update.encode()).unwrap();
        assert_eq!(
            decoded.clients[0].blocks[0].item().unwrap().content,
            WireContent::Type(WireTypeRef::Other(tag))
        );
    }
    // XmlHook (5) is refused because Yjs reads a hook-name key after it and yrs reads
    // no payload; Doc (9) and undefined (15) have no Yjs reader. Refused here.
    for tag in [5_u8, 9, 15] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(
                ContentSpec::TypeOther(tag),
                "default",
            ))],
        );
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::UnsupportedTypeRef),
            "ref {tag}"
        );
    }
}

#[test]
fn deeply_nested_any_is_refused_iteratively() {
    for depth in [65_usize, 50_000] {
        let mut blocks = paragraph_blocks();
        blocks.push(RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::AnyRaw {
                count: 1,
                bytes: deep_any_bytes(depth),
            },
        )));
        let update = UpdateSpec::one_client(42, 0, blocks);
        assert_eq!(
            WireUpdate::decode(&update.encode()),
            Err(WireError::AnyTooDeep),
            "depth {depth}"
        );
    }
    // Just inside the limit decodes.
    let mut blocks = paragraph_blocks();
    blocks.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::AnyRaw {
            count: 1,
            bytes: deep_any_bytes(64),
        },
    )));
    assert!(WireUpdate::decode(&UpdateSpec::one_client(42, 0, blocks).encode()).is_ok());
}

#[test]
fn a_buffer_inside_any_is_reported() {
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Any(vec![AnySpec::Array(vec![AnySpec::Buffer(vec![9])])]),
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    let WireContent::Any(summary) = &decoded.clients[0].blocks[0].item().unwrap().content else {
        panic!("any content");
    };
    assert!(summary.has_buffer);
    assert!(!summary.has_bigint);
    assert_eq!(summary.count, 1);
}

#[test]
fn a_bigint_inside_any_is_reported() {
    // Top-level and nested: the summary flags a tag-122 anywhere inside the values.
    for content in [
        ContentSpec::Any(vec![AnySpec::BigInt(2)]),
        ContentSpec::Any(vec![AnySpec::Array(vec![AnySpec::Map(vec![(
            "k".into(),
            AnySpec::BigInt(-7),
        )])])]),
    ] {
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![RawBlock::item(BlockSpec::root(content, "default"))],
        );
        let decoded = WireUpdate::decode(&update.encode()).unwrap();
        let WireContent::Any(summary) = &decoded.clients[0].blocks[0].item().unwrap().content
        else {
            panic!("any content");
        };
        assert!(summary.has_bigint);
        assert!(!summary.has_buffer);
    }
    // An ordinary integer is not a BigInt.
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Any(vec![AnySpec::Int(2)]),
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    let WireContent::Any(summary) = &decoded.clients[0].blocks[0].item().unwrap().content else {
        panic!("any content");
    };
    assert!(!summary.has_bigint);
}

#[test]
fn a_large_any_decodes_to_a_summary_without_storing_values() {
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::AnyRaw {
                count: 200_000,
                bytes: vec![126; 200_000],
            },
            "default",
        ))],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    let block = &decoded.clients[0].blocks[0];
    assert_eq!(block.len, 200_000);
    let WireContent::Any(summary) = &block.item().unwrap().content else {
        panic!("any content");
    };
    assert_eq!(summary.count, 200_000);
    assert!(!summary.has_buffer);
}

#[test]
fn a_bad_format_value_is_refused() {
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Format {
                key: "bold".into(),
                value_json: "{".into(),
            },
        ))],
    );
    assert_eq!(
        WireUpdate::decode(&update.encode()),
        Err(WireError::BadJson)
    );
}

#[test]
fn delete_set_ranges_are_bounded() {
    let empty =
        UpdateSpec::one_client(42, 0, paragraph_blocks()).with_deletes(vec![(42, vec![(0, 0)])]);
    assert_eq!(
        WireUpdate::decode(&empty.encode()),
        Err(WireError::EmptyDeleteRange)
    );
    let overlap = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(42, vec![(0, 3), (2, 1)])]);
    assert_eq!(
        WireUpdate::decode(&overlap.encode()),
        Err(WireError::OverlappingDeleteRange)
    );
    let overflow = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(42, vec![(1_u32 << 31, 1)])]);
    assert_eq!(
        WireUpdate::decode(&overflow.encode()),
        Err(WireError::ClockOverflow)
    );
    // Adjacent ranges merge, as honest writers emit them merged.
    let adjacent = UpdateSpec::one_client(42, 0, paragraph_blocks())
        .with_deletes(vec![(42, vec![(0, 1), (1, 2)])]);
    let decoded = WireUpdate::decode(&adjacent.encode()).unwrap();
    assert_eq!(decoded.delete_set[0].ranges, vec![0..3]);
}

#[test]
fn fifty_thousand_clients_look_up_without_scanning() {
    // One item per client, 50,000 clients, and every client deleted at clock 0. The loop
    // looks up every client through all four index-backed lookups, so replacing either
    // hash index with a scan of every client entry makes the loop quadratic (about
    // n^2 / 2 entry comparisons per lookup kind); the test fails when the lookups
    // exceed 3 s, while the indexed version finishes in well under a second.
    let clients: Vec<ClientSpec> = (1..=50_000_u64)
        .map(|client| ClientSpec {
            client,
            start_clock: 0,
            blocks: vec![RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            ))],
        })
        .collect();
    let deletes: Vec<(u64, Vec<(u32, u32)>)> = (1..=50_000_u64)
        .map(|client| (client, vec![(0, 1)]))
        .collect();
    let update = UpdateSpec { clients, deletes };
    let started = std::time::Instant::now();
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    assert_eq!(decoded.clients.len(), 50_000);
    assert_eq!(decoded.delete_set.len(), 50_000);
    for client in 1..=50_000_u64 {
        // Deadline checked inside the loop, so a scan regression fails here past
        // 3 s instead of running the quadratic loop to completion first.
        if client % 1024 == 0 {
            assert!(
                started.elapsed() <= std::time::Duration::from_secs(3),
                "lookups took {:?} by client {client}: a scan replaced an index",
                started.elapsed()
            );
        }
        let index = (client - 1) as usize;
        assert_eq!(
            decoded.block_loc(Wid::new(client, 0)),
            Some((index, 0)),
            "block_loc {client}"
        );
        assert_eq!(decoded.end_clock(client), Some(1), "end_clock {client}");
        assert!(
            decoded.delete_contains(client, 0),
            "delete_contains {client}"
        );
        assert!(
            decoded.range_wholly_deleted(client, 0, 1),
            "range_wholly_deleted {client}"
        );
        assert!(
            !decoded.delete_contains(client, 1),
            "delete past end {client}"
        );
        assert!(
            !decoded.range_wholly_deleted(client, 0, 2),
            "range past deleted end {client}"
        );
    }
    assert!(
        started.elapsed() <= std::time::Duration::from_secs(3),
        "lookups took {:?}",
        started.elapsed()
    );
}

// --- yrs parity (W4-3): the same bytes through both decoders -------------------
//
// yrs 0.28 keeps `Update`'s blocks crate-private, so parity cannot be read off
// `Update::decode_v1` directly. It is checked through yrs's public surface instead:
// `delete_set()` and `insertions(true)` on the yrs side must equal the wire blocks
// and delete ranges exactly (ids and lengths), and yrs's own decode-encode round
// trip must preserve every block id, length and content kind the wire decoder reads.

use std::collections::BTreeMap;

use yrs::updates::decoder::Decode as _;
use yrs::updates::encoder::Encode as _;

/// Sorts ranges and merges overlapping or adjacent ones, dropping empty ones.
fn merge_ranges(ranges: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut sorted: Vec<(u32, u32)> = ranges.iter().copied().filter(|(s, e)| s < e).collect();
    sorted.sort_unstable();
    let mut out: Vec<(u32, u32)> = Vec::new();
    for (start, end) in sorted {
        match out.last_mut() {
            Some(last) if start <= last.1 => {
                if end > last.1 {
                    last.1 = end;
                }
            }
            _ => out.push((start, end)),
        }
    }
    out
}

fn idset_ranges(set: &yrs::IdSet) -> BTreeMap<u64, Vec<(u32, u32)>> {
    let mut out: BTreeMap<u64, Vec<(u32, u32)>> = BTreeMap::new();
    for (client, ranges) in set.iter() {
        let list: Vec<(u32, u32)> = ranges
            .into_iter()
            .map(|range| (range.start, range.end))
            .collect();
        let merged = merge_ranges(&list);
        if !merged.is_empty() {
            out.insert(client.get(), merged);
        }
    }
    out
}

fn wire_delete_ranges(update: &WireUpdate) -> BTreeMap<u64, Vec<(u32, u32)>> {
    let mut out: BTreeMap<u64, Vec<(u32, u32)>> = BTreeMap::new();
    for entry in &update.delete_set {
        let list: Vec<(u32, u32)> = entry
            .ranges
            .iter()
            .map(|range| (range.start, range.end))
            .collect();
        let merged = merge_ranges(&list);
        if !merged.is_empty() {
            out.insert(entry.client, merged);
        }
    }
    out
}

fn wire_block_ranges(update: &WireUpdate) -> BTreeMap<u64, Vec<(u32, u32)>> {
    let mut out: BTreeMap<u64, Vec<(u32, u32)>> = BTreeMap::new();
    for entry in &update.clients {
        let list: Vec<(u32, u32)> = entry
            .blocks
            .iter()
            .map(|block| (block.id.clock, block.end_clock()))
            .collect();
        let merged = merge_ranges(&list);
        if !merged.is_empty() {
            out.insert(entry.client, merged);
        }
    }
    out
}

/// Every block as `(client, clock, len, kind)`, sorted: the shape both decoders must agree on.
fn block_sigs(update: &WireUpdate) -> Vec<(u64, u32, u32, String)> {
    let mut sigs = Vec::new();
    for block in update.iter_blocks() {
        let kind = match &block.kind {
            WireBlockKind::Gc => "gc".to_string(),
            WireBlockKind::Item(item) => match &item.content {
                WireContent::Deleted => "deleted".to_string(),
                WireContent::Text(text) => format!("text:{text}"),
                WireContent::Format { key, value_json } => format!("format:{key}={value_json}"),
                WireContent::Any(summary) => {
                    format!(
                        "any:{}:{}:{}",
                        summary.count, summary.has_buffer, summary.has_bigint
                    )
                }
                WireContent::Type(WireTypeRef::XmlElement(name)) => {
                    format!("type:xml-element:{name}")
                }
                WireContent::Type(WireTypeRef::XmlText) => "type:xml-text".to_string(),
                WireContent::Type(WireTypeRef::Other(tag)) => format!("type:other:{tag}"),
            },
        };
        sigs.push((block.id.client, block.id.clock, block.len, kind));
    }
    sigs.sort();
    sigs
}

fn assert_yrs_parity(bytes: &[u8]) {
    let wire = WireUpdate::decode(bytes).unwrap();
    let update = yrs::Update::decode_v1(bytes).unwrap();
    assert_eq!(
        wire_delete_ranges(&wire),
        idset_ranges(update.delete_set()),
        "delete sets differ"
    );
    assert_eq!(
        wire_block_ranges(&wire),
        idset_ranges(&update.insertions(true)),
        "block coverage (ids and lengths) differs"
    );
    let reencoded = update.encode_v1();
    let wire2 = WireUpdate::decode(&reencoded).unwrap();
    assert_eq!(
        block_sigs(&wire),
        block_sigs(&wire2),
        "yrs re-encode changed a block"
    );
}

/// A yrs document counting text in UTF-16 units, as Yjs does.
fn utf16_doc(client: u64) -> yrs::Doc {
    let mut options = yrs::Options::with_client_id(yrs::ClientID::new(client));
    options.offset_kind = yrs::OffsetKind::Utf16;
    yrs::Doc::with_options(options)
}

#[test]
fn real_yrs_updates_read_the_same_in_wire_as_in_yrs() {
    use yrs::ReadTxn as _;
    use yrs::Text as _;
    use yrs::Transact as _;
    use yrs::Xml as _;
    use yrs::XmlFragment as _;

    let doc_one = utf16_doc(11);
    let fragment = doc_one.get_or_insert_xml_fragment("default");
    {
        let mut txn = doc_one.transact_mut();
        let element = fragment.insert(&mut txn, 0, yrs::XmlElementPrelim::empty("paragraph"));
        element.insert_attribute(&mut txn, "id", "p1");
        let text = element.push_back(&mut txn, yrs::XmlTextPrelim::new(""));
        text.insert(&mut txn, 0, "héllo😀");
        let mut attrs = yrs::types::Attrs::new();
        attrs.insert(std::sync::Arc::from("bold"), yrs::Any::Bool(true));
        text.format(&mut txn, 0, 2, attrs);
        let mut map = std::collections::HashMap::new();
        map.insert("answer".to_string(), yrs::Any::from(42));
        map.insert(
            "tags".to_string(),
            yrs::Any::Array(std::sync::Arc::from([
                yrs::Any::from("x"),
                yrs::Any::Bool(true),
                yrs::Any::Null,
            ])),
        );
        // Embedded Any map and array, held as attributes of the XmlText. yrs writes
        // text embeds as Embed content, which the wire grammar refuses by design, so
        // Any content inside an XML tree rides as an attribute value, as in Yjs.
        text.insert_attribute(&mut txn, "data", yrs::Any::Map(std::sync::Arc::new(map)));
        text.insert_attribute(
            &mut txn,
            "list",
            yrs::Any::Array(std::sync::Arc::from([
                yrs::Any::from(1.5),
                yrs::Any::Null,
                yrs::Any::from("y"),
            ])),
        );
        text.remove_range(&mut txn, 0, 1);
        fragment.insert(&mut txn, 1, yrs::XmlElementPrelim::empty("aside"));
        fragment.remove(&mut txn, 1);
    }
    let full_one = doc_one
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    assert_yrs_parity(&full_one);
    let state_one = doc_one.transact().state_vector();

    let doc_two = utf16_doc(22);
    {
        let mut txn = doc_two.transact_mut();
        txn.apply_update(yrs::Update::decode_v1(&full_one).unwrap())
            .unwrap();
    }
    let fragment_two = doc_two.get_or_insert_xml_fragment("default");
    {
        let mut txn = doc_two.transact_mut();
        let note = fragment_two.push_back(&mut txn, yrs::XmlElementPrelim::empty("note"));
        note.push_back(&mut txn, yrs::XmlTextPrelim::new("hi2"));
        fragment_two.remove(&mut txn, 0);
    }
    let full_two = doc_two
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    assert_yrs_parity(&full_two);
    // Incremental diff against doc_one's state before doc_two existed.
    let diff_two = doc_two.transact().encode_state_as_update_v1(&state_one);
    assert_yrs_parity(&diff_two);

    {
        let mut txn = doc_one.transact_mut();
        txn.apply_update(yrs::Update::decode_v1(&diff_two).unwrap())
            .unwrap();
    }
    {
        let mut txn = doc_one.transact_mut();
        fragment.push_back(&mut txn, yrs::XmlElementPrelim::empty("footer"));
    }
    let diff_one = doc_one.transact().encode_state_as_update_v1(&state_one);
    assert_yrs_parity(&diff_one);
}

#[test]
fn yrs_verdicts_on_hand_written_updates_are_pinned() {
    // Every shape the tests above build by hand, run through yrs's decoder too.
    // The `yrs_ok` flag pins what yrs 0.28 actually does with the bytes: for shapes
    // the wire decoder refuses, yrs often accepts anyway (it masks client ids,
    // wraps wide varints, drops empty blocks and ignores trailing bytes), which is
    // exactly what the wire decoder's bounds exist to refuse before yrs sees them.
    // Two hostile shapes are not fed to yrs: `Any` integer magnitudes past i64 (yrs
    // negates the wrapped magnitude and panics in debug builds) and 50,000-deep
    // `Any` nesting (yrs recurses and overflows the stack). The wire decoder refuses
    // both iteratively, as its own tests show. `parity` additionally requires the
    // full block-level parity check above on accepted updates.
    type Verdict = (&'static str, Vec<u8>, Result<(), WireError>, bool, bool);
    let mut cases: Vec<Verdict> = Vec::new();
    let one = |blocks: Vec<RawBlock>| UpdateSpec::one_client(42, 0, blocks).encode();
    let root = |content: ContentSpec| RawBlock::item(BlockSpec::root(content, "default"));

    // Accepted by both decoders, with full parity.
    let mut full = paragraph_blocks();
    full.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Format {
            key: "bold".into(),
            value_json: "{}".into(),
        },
    )));
    full.push(RawBlock::item(
        BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(2)])).with_parent_sub("level"),
    ));
    full.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Deleted(2),
    )));
    full.push(RawBlock::gc(3));
    cases.push((
        "valid paragraph update",
        UpdateSpec::one_client(42, 0, full)
            .with_deletes(vec![(42, vec![(9, 1)])])
            .encode(),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "utf16 string",
        UpdateSpec::one_client(7, 0, vec![root(ContentSpec::Text("😀".into()))]).encode(),
        Ok(()),
        true,
        true,
    ));
    let mut flagged = paragraph_blocks();
    flagged.push(RawBlock::item(
        BlockSpec::inherited((42, 2), ContentSpec::Text("x".into())).with_parent_sub("lang"),
    ));
    cases.push((
        "parent_sub flagged with origin",
        one(flagged),
        Ok(()),
        true,
        true,
    ));
    for tag in [0_u8, 1, 2, 4] {
        cases.push((
            "reported type ref",
            one(vec![root(ContentSpec::TypeOther(tag))]),
            Ok(()),
            true,
            true,
        ));
    }
    cases.push((
        "any buffer",
        one(vec![root(ContentSpec::Any(vec![AnySpec::Buffer(vec![9])]))]),
        Ok(()),
        true,
        true,
    ));
    // No parity flag: yrs reads tag 122 into Number::Int and writes a small int back
    // as tag 125, so its re-encode drops the BigInt tag this decoder reports. That
    // normalization is yrs's; the wire summary still reports the tag as written.
    cases.push((
        "any bigint nested",
        one(vec![root(ContentSpec::Any(vec![AnySpec::Array(vec![
            AnySpec::Map(vec![("k".into(), AnySpec::BigInt(-7))]),
        ])]))]),
        Ok(()),
        true,
        false,
    ));
    let limit = (1_i64 << 53) - 1;
    cases.push((
        "any int at limit",
        one(vec![root(ContentSpec::Any(vec![AnySpec::Int(limit)]))]),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "any minus zero",
        one(vec![root(ContentSpec::AnyRaw {
            count: 1,
            bytes: vec![125, 0x40],
        })]),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "large any of nulls",
        one(vec![root(ContentSpec::AnyRaw {
            count: 200_000,
            bytes: vec![126; 200_000],
        })]),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "adjacent delete ranges",
        UpdateSpec::one_client(42, 0, paragraph_blocks())
            .with_deletes(vec![(42, vec![(0, 1), (1, 2)])])
            .encode(),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "start clock at i32 max, no blocks",
        UpdateSpec {
            clients: vec![ClientSpec {
                client: 42,
                start_clock: i32::MAX as u32,
                blocks: Vec::new(),
            }],
            deletes: Vec::new(),
        }
        .encode(),
        Ok(()),
        true,
        true,
    ));
    cases.push((
        "largest client id",
        UpdateSpec::one_client((1_u64 << 53) - 1, 0, paragraph_blocks()).encode(),
        Ok(()),
        true,
        true,
    ));

    // Refused by the wire decoder. The yrs flag is yrs 0.28's observed verdict.
    let valid_bytes = UpdateSpec::one_client(42, 0, paragraph_blocks()).encode();
    cases.push((
        "truncated",
        valid_bytes[..valid_bytes.len() - 1].to_vec(),
        Err(WireError::Truncated),
        false,
        false,
    ));
    let mut trailing = valid_bytes.clone();
    trailing.push(0);
    cases.push((
        "trailing byte",
        trailing,
        Err(WireError::TrailingBytes),
        true,
        false,
    ));
    // yrs debug-asserts the 53-bit bound in ClientID::new, so feeding it this header
    // panics in a debug build instead of returning an error (the verdict check below
    // reads that panic as a refusal). In release it would mask onto client 0.
    cases.push((
        "oversized client id",
        UpdateSpec::one_client(1_u64 << 53, 0, paragraph_blocks()).encode(),
        Err(WireError::LengthOverflow),
        false,
        false,
    ));
    cases.push((
        "padded client varint",
        // Client 42 in two bytes, then clock 0 and an empty delete set: the padding
        // is the only defect, and yrs accepts the longer form.
        vec![1, 0, 0xaa, 0x00, 0, 0],
        Err(WireError::NonCanonicalVarint),
        true,
        false,
    ));
    cases.push((
        "signed int past limit",
        one(vec![root(ContentSpec::Any(vec![AnySpec::Int(limit + 1)]))]),
        Err(WireError::LengthOverflow),
        true,
        false,
    ));
    cases.push((
        "start clock past i32 max, no blocks",
        UpdateSpec {
            clients: vec![ClientSpec {
                client: 42,
                start_clock: (i32::MAX as u32) + 1,
                blocks: Vec::new(),
            }],
            deletes: Vec::new(),
        }
        .encode(),
        Err(WireError::ClockOverflow),
        true,
        false,
    ));
    let entry = ClientSpec {
        client: 42,
        start_clock: 0,
        blocks: vec![root(ContentSpec::TypeXmlElement("paragraph".into()))],
    };
    cases.push((
        "duplicate client",
        UpdateSpec {
            clients: vec![entry.clone(), entry],
            deletes: Vec::new(),
        }
        .encode(),
        Err(WireError::DuplicateClient),
        true,
        false,
    ));
    cases.push((
        "duplicate delete client",
        UpdateSpec::one_client(42, 0, paragraph_blocks())
            .with_deletes(vec![(43, vec![(0, 1)]), (43, vec![(2, 1)])])
            .encode(),
        Err(WireError::DuplicateClient),
        true,
        false,
    ));
    cases.push((
        "empty gc block",
        one(vec![RawBlock::gc(0)]),
        Err(WireError::EmptyBlock),
        false,
        false,
    ));
    cases.push((
        "empty text block",
        one(vec![root(ContentSpec::Text(String::new()))]),
        Err(WireError::EmptyBlock),
        true,
        false,
    ));
    cases.push((
        "empty any block",
        one(vec![root(ContentSpec::Any(Vec::new()))]),
        Err(WireError::EmptyBlock),
        true,
        false,
    ));
    cases.push((
        "empty deleted block",
        one(vec![RawBlock::item(BlockSpec::child(
            (42, 0),
            ContentSpec::Deleted(0),
        ))]),
        Err(WireError::EmptyBlock),
        true,
        false,
    ));
    cases.push((
        "clock range past i32 max",
        UpdateSpec::one_client(
            42,
            i32::MAX as u32,
            vec![root(ContentSpec::Text("x".into()))],
        )
        .encode(),
        Err(WireError::ClockOverflow),
        true,
        false,
    ));
    cases.push((
        "info bit 4",
        one(vec![RawBlock::item(
            BlockSpec::root(ContentSpec::Text("x".into()), "default").with_info_extra(0x10),
        )]),
        Err(WireError::InfoBit4),
        true,
        false,
    ));
    cases.push((
        "flagged gc",
        one(vec![RawBlock::Gc {
            len: 1,
            info_extra: 0x80,
        }]),
        Err(WireError::BadGcSkipFlags),
        false,
        false,
    ));
    cases.push((
        "flagged skip",
        one(vec![RawBlock::Skip {
            len: 1,
            info_extra: 0x40,
        }]),
        Err(WireError::BadGcSkipFlags),
        false,
        false,
    ));
    cases.push((
        "plain skip",
        one(vec![RawBlock::Skip {
            len: 1,
            info_extra: 0,
        }]),
        Ok(()),
        true,
        true,
    ));
    let mut bad_parent =
        BlockSpec::root(ContentSpec::TypeXmlElement("paragraph".into()), "default");
    bad_parent.parent_info_override = Some(2);
    cases.push((
        "parent info 2",
        one(vec![RawBlock::item(bad_parent)]),
        Err(WireError::BadParentInfo),
        false,
        false,
    ));
    // yrs reads one more JSON string than the count declares, so this shape fails
    // its decode as well as ours.
    cases.push((
        "json content",
        one(vec![root(ContentSpec::Json(vec!["1".into()]))]),
        Err(WireError::UnsupportedContent),
        false,
        false,
    ));
    for (name, content) in [
        ("binary content", ContentSpec::Binary(vec![1, 2, 3])),
        ("embed content", ContentSpec::Embed("{}".into())),
    ] {
        cases.push((
            name,
            one(vec![root(content)]),
            Err(WireError::UnsupportedContent),
            true,
            false,
        ));
    }
    cases.push((
        "doc content",
        one(vec![root(ContentSpec::Doc)]),
        Err(WireError::UnsupportedContent),
        false,
        false,
    ));
    cases.push((
        "move content",
        one(vec![root(ContentSpec::Move)]),
        Err(WireError::UnsupportedContent),
        false,
        false,
    ));
    cases.push((
        "unknown content ref 12",
        one(vec![root(ContentSpec::RawRef(12))]),
        Err(WireError::UnsupportedContent),
        false,
        false,
    ));
    for (tag, yrs_ok) in [(7_u8, false), (5, true), (9, true), (15, true)] {
        cases.push((
            "refused type ref",
            one(vec![root(ContentSpec::TypeOther(tag))]),
            Err(WireError::UnsupportedTypeRef),
            yrs_ok,
            false,
        ));
    }
    let mut deep = paragraph_blocks();
    deep.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::AnyRaw {
            count: 1,
            bytes: deep_any_bytes(65),
        },
    )));
    cases.push((
        "any nested 65 deep",
        one(deep),
        Err(WireError::AnyTooDeep),
        true,
        false,
    ));
    cases.push((
        "bad format json",
        one(vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Format {
                key: "bold".into(),
                value_json: "{".into(),
            },
        ))]),
        Err(WireError::BadJson),
        false,
        false,
    ));
    cases.push((
        "empty delete range",
        UpdateSpec::one_client(42, 0, paragraph_blocks())
            .with_deletes(vec![(42, vec![(0, 0)])])
            .encode(),
        Err(WireError::EmptyDeleteRange),
        true,
        false,
    ));
    cases.push((
        "overlapping delete ranges",
        UpdateSpec::one_client(42, 0, paragraph_blocks())
            .with_deletes(vec![(42, vec![(0, 3), (2, 1)])])
            .encode(),
        Err(WireError::OverlappingDeleteRange),
        true,
        false,
    ));
    cases.push((
        "delete range past i32 max",
        UpdateSpec::one_client(42, 0, paragraph_blocks())
            .with_deletes(vec![(42, vec![(1_u32 << 31, 1)])])
            .encode(),
        Err(WireError::ClockOverflow),
        true,
        false,
    ));
    // One block whose text string is a lone 0xFF byte: invalid UTF-8.
    let mut bad_utf8 = vec![1, 1, 42, 0, 0x04, 1, 7];
    bad_utf8.extend_from_slice(b"default");
    bad_utf8.extend_from_slice(&[1, 0xff, 0]);
    cases.push((
        "invalid utf-8 string",
        bad_utf8,
        Err(WireError::BadUtf8),
        false,
        false,
    ));

    for (name, bytes, wire, yrs_ok, parity) in cases {
        match wire {
            Ok(()) => assert!(WireUpdate::decode(&bytes).is_ok(), "{name}: wire refused"),
            Err(error) => assert_eq!(WireUpdate::decode(&bytes), Err(error), "{name}"),
        }
        // A panic inside yrs counts as a refusal: it has no error to return for these
        // bytes (see the oversized client id case).
        let yrs_actual = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            yrs::Update::decode_v1(&bytes).is_ok()
        }))
        .unwrap_or(false);
        assert_eq!(yrs_actual, yrs_ok, "{name}: yrs verdict");
        if parity {
            assert_yrs_parity(&bytes);
        }
    }
}

#[test]
fn wire_block_size_and_minimal_frame_peak_stay_pinned() {
    // `WireBlock` measured 168 bytes; one is stored per block in the frame and the
    // smallest block (a GC block) is two input bytes, so retained memory runs at
    // about 84 bytes per input byte for a minimal-blocks frame. Pin the size (with
    // one growth step of headroom) and the retained bytes of a maximal frame, so
    // the factor cannot grow unnoticed. The per-update cap that bounds the peak in
    // production is `CrdtConfig::max_update_bytes` (1 MiB by default).
    let block_size = std::mem::size_of::<WireBlock>();
    assert!(block_size <= 176, "WireBlock grew to {block_size} bytes");
    let spec = UpdateSpec::one_client(42, 0, (0..524_284).map(|_| RawBlock::gc(1)).collect());
    let bytes = spec.encode();
    assert!(bytes.len() <= 1_048_576, "frame is {} bytes", bytes.len());
    let decoded = WireUpdate::decode(&bytes).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.blocks.len(), 524_284);
    let retained = entry.blocks.capacity() * block_size;
    assert!(
        retained <= 96 * 1024 * 1024,
        "minimal frame retains {retained} bytes"
    );
}

#[test]
fn one_block_per_client_frame_peak_stays_pinned() {
    // The other extreme: one minimal GC block per client. Each client entry is
    // `[1, id, 0, 0x00, 1]` (5 to 7 input bytes as ids grow), so 152,154 clients
    // fill a 1 MiB frame. Without shrinking, each client's `blocks` retains the
    // four-block minimum allocation (672 bytes at the pinned 168-byte block)
    // for one stored block; with shrinking it retains one. Pin the retained
    // bytes the same way as the single-client shape above, counting block and
    // skipped capacities plus the client entries themselves, so this shape
    // cannot grow back past the single-client worst case unnoticed. The 40 MiB
    // pin is not the full peak: the counted measure leaves out the `clients`
    // doubling while it grows (about 8.4 + 16.8 MB), `block_index` (about
    // 4.5 MB), `seen_clients` (about 2.4 MB) and allocator headers. The true
    // peak for this shape is about 50 MB, not the about 35 MB counted here.
    let block_size = std::mem::size_of::<WireBlock>();
    let client_size = std::mem::size_of::<WireClient>();
    assert!(block_size <= 176, "WireBlock grew to {block_size} bytes");
    let clients: Vec<ClientSpec> = (1..=152_154_u64)
        .map(|client| ClientSpec {
            client,
            start_clock: 0,
            blocks: vec![RawBlock::gc(1)],
        })
        .collect();
    let spec = UpdateSpec {
        clients,
        deletes: Vec::new(),
    };
    let bytes = spec.encode();
    assert!(bytes.len() <= 1_048_576, "frame is {} bytes", bytes.len());
    let decoded = WireUpdate::decode(&bytes).unwrap();
    assert_eq!(decoded.clients.len(), 152_154);
    let retained = decoded
        .clients
        .iter()
        .map(|entry| {
            entry.blocks.capacity() * block_size
                + entry.skipped.capacity() * std::mem::size_of::<std::ops::Range<u32>>()
        })
        .sum::<usize>()
        + decoded.clients.capacity() * client_size;
    assert!(
        retained <= 40 * 1024 * 1024,
        "one-block-per-client frame retains {retained} bytes for {} input bytes",
        bytes.len()
    );
    assert_eq!(decoded.clients.capacity(), decoded.clients.len());
    assert!(
        decoded
            .clients
            .iter()
            .all(|entry| entry.blocks.len() == 1 && entry.blocks.capacity() == 1),
        "per-client blocks were not shrunk to fit"
    );
}

#[test]
fn skip_ranges_are_reported_on_the_client_entry() {
    // Client 42 at 0: a million-clock Skip stands before the one carried block, so
    // start_clock stays 0 while the block sits at 1,000,000 and the gap is visible.
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::Skip {
                len: 1_000_000,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
        ],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.start_clock, 0);
    assert_eq!(entry.skipped, vec![0..1_000_000]);
    assert_eq!(entry.blocks.len(), 1);
    assert_eq!(entry.blocks[0].id, Wid::new(42, 1_000_000));
    assert_eq!(entry.end_clock(), 1_000_001);
    assert_eq!(decoded.block_at(Wid::new(42, 999_999)), None);
    assert!(decoded.block_at(Wid::new(42, 1_000_000)).is_some());

    // Several Skips keep clock order, one range each, around the carried blocks.
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::Skip {
                len: 2,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
            RawBlock::Skip {
                len: 3,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("y".into()), "default")),
        ],
    );
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.skipped, vec![0..2, 3..6]);
    assert_eq!(entry.blocks[0].id, Wid::new(42, 2));
    assert_eq!(entry.blocks[1].id, Wid::new(42, 6));
    assert_eq!(entry.end_clock(), 7);

    // No Skip means no ranges, and a client with no Skips anywhere is unaffected.
    let decoded =
        WireUpdate::decode(&UpdateSpec::one_client(42, 0, paragraph_blocks()).encode()).unwrap();
    assert!(decoded.clients[0].skipped.is_empty());
}

#[test]
fn adjacent_trailing_and_skip_only_ranges_are_reported() {
    // Two adjacent Skips stay two ranges: unlike delete-set ranges, skipped
    // ranges are never merged.
    let adjacent = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::Skip {
                len: 2,
                info_extra: 0,
            },
            RawBlock::Skip {
                len: 3,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
        ],
    );
    let decoded = WireUpdate::decode(&adjacent.encode()).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.skipped, vec![0..2, 2..5]);
    assert_eq!(entry.blocks.len(), 1);
    assert_eq!(entry.blocks[0].id, Wid::new(42, 5));
    assert_eq!(entry.end_clock(), 6);

    // A trailing Skip is reported, but `end_clock` stops at the last carried
    // block before it.
    let trailing = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
            RawBlock::Skip {
                len: 3,
                info_extra: 0,
            },
        ],
    );
    let decoded = WireUpdate::decode(&trailing.encode()).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.skipped, vec![1..4]);
    assert_eq!(entry.blocks.len(), 1);
    assert_eq!(entry.end_clock(), 1);
    assert_eq!(decoded.end_clock(42), Some(1));
    assert_eq!(decoded.block_at(Wid::new(42, 1)), None);

    // A Skip-only entry carries no blocks, and its end clock is its start clock.
    let only = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 5,
            info_extra: 0,
        }],
    );
    let decoded = WireUpdate::decode(&only.encode()).unwrap();
    let entry = &decoded.clients[0];
    assert_eq!(entry.skipped, vec![0..5]);
    assert!(entry.blocks.is_empty());
    assert_eq!(entry.end_clock(), 0);
    assert_eq!(decoded.end_clock(42), Some(0));
    assert_eq!(decoded.block_at(Wid::new(42, 0)), None);
}

#[test]
fn yjs_skip_fixtures_decode_around_the_gap() {
    // Real Yjs 13.6.33 bytes generated by fixtures/skip_gen.ts (client 4242).
    // Transaction 1 writes a paragraph element, its id attribute, an XmlText and
    // "one" (clocks 0, 1, 2, 3..6); each later transaction appends one word.
    let merged = WireUpdate::decode(include_bytes!("fixtures/skip-merge-1-3.bin")).unwrap();
    assert_eq!(merged.clients.len(), 1);
    assert_eq!(merged.clients[0].client, 4242);
    let ids_lens: Vec<(u32, u32)> = merged.clients[0]
        .blocks
        .iter()
        .map(|block| (block.id.clock, block.len))
        .collect();
    assert_eq!(ids_lens, vec![(0, 1), (1, 1), (2, 1), (3, 3), (9, 5)]);
    assert_eq!(merged.end_clock(4242), Some(14));
    assert_eq!(merged.clients[0].end_clock(), 14);
    // Transaction 2 ("two", clocks 6..9) is the one Skip Yjs wrote here.
    assert_eq!(merged.clients[0].skipped, vec![6..9]);
    for gap_clock in [6, 7, 8] {
        assert_eq!(
            merged.block_at(Wid::new(4242, gap_clock)),
            None,
            "gap clock {gap_clock}"
        );
        assert_eq!(
            merged.block_loc(Wid::new(4242, gap_clock)),
            None,
            "gap clock {gap_clock}"
        );
        assert!(!merged.covers(4242, gap_clock), "gap clock {gap_clock}");
    }
    assert!(merged.block_at(Wid::new(4242, 3)).is_some());
    assert!(merged.block_at(Wid::new(4242, 9)).is_some());

    let merged135 = WireUpdate::decode(include_bytes!("fixtures/skip-merge-1-3-5.bin")).unwrap();
    let ids_lens: Vec<(u32, u32)> = merged135.clients[0]
        .blocks
        .iter()
        .map(|block| (block.id.clock, block.len))
        .collect();
    assert_eq!(
        ids_lens,
        vec![(0, 1), (1, 1), (2, 1), (3, 3), (9, 5), (18, 4)]
    );
    assert_eq!(merged135.end_clock(4242), Some(22));
    // Transactions 2 ("two", 6..9) and 4 ("four", 14..18) are the two Skips here.
    assert_eq!(merged135.clients[0].skipped, vec![6..9, 14..18]);
    for gap_clock in [6, 14] {
        assert_eq!(
            merged135.block_at(Wid::new(4242, gap_clock)),
            None,
            "gap clock {gap_clock}"
        );
    }
    assert!(merged135.block_at(Wid::new(4242, 18)).is_some());

    // No pending fixture: encodeStateAsUpdate with transaction 3 pending writes
    // the same bytes as the merge above (see fixtures/skip_gen.ts), so there is
    // no second shape for the decoder to read.

    // A Skip before the first carried block: the block keeps its written clock.
    let leading = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::Skip {
                len: 2,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
        ],
    );
    let decoded = WireUpdate::decode(&leading.encode()).unwrap();
    assert_eq!(decoded.clients[0].skipped, vec![0..2]);
    assert_eq!(decoded.clients[0].blocks.len(), 1);
    assert_eq!(decoded.clients[0].blocks[0].id, Wid::new(42, 2));
    assert_eq!(decoded.block_at(Wid::new(42, 0)), None);
    assert_eq!(decoded.block_at(Wid::new(42, 1)), None);
    assert!(decoded.block_at(Wid::new(42, 2)).is_some());
    assert_eq!(decoded.end_clock(42), Some(3));
}

#[test]
fn yjs_skip_fixtures_agree_with_yrs() {
    for bytes in [
        &include_bytes!("fixtures/skip-merge-1-3.bin")[..],
        &include_bytes!("fixtures/skip-merge-1-3-5.bin")[..],
    ] {
        assert_yrs_parity(bytes);
    }
}

#[test]
fn hostile_skip_blocks_are_refused() {
    let zero = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 0,
            info_extra: 0,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&zero.encode()),
        Err(WireError::EmptyBlock)
    );
    let flagged = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0x40,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&flagged.encode()),
        Err(WireError::BadGcSkipFlags)
    );
    let overflow = UpdateSpec::one_client(
        42,
        i32::MAX as u32,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&overflow.encode()),
        Err(WireError::ClockOverflow)
    );
}

#[test]
fn mutated_updates_never_panic_the_decoder() {
    // The corpus covers a rich valid update (every content kind, a delete set), a
    // parity-shaped largest-client and any-at-the-limit update, a hand-built Skip,
    // and the real Yjs Skip fixtures. Each is swept at every truncated prefix and
    // every single-byte flip (XOR 0xFF, set to 0x00, set to 0x80): decode must
    // return Ok or Err, and a panic fails this test at the panicking line.
    let mut rich_blocks = paragraph_blocks();
    rich_blocks.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Format {
            key: "bold".into(),
            value_json: "{}".into(),
        },
    )));
    rich_blocks.push(RawBlock::item(
        BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(2)])).with_parent_sub("level"),
    ));
    rich_blocks.push(RawBlock::item(BlockSpec::child(
        (42, 1),
        ContentSpec::Deleted(2),
    )));
    rich_blocks.push(RawBlock::gc(3));
    let rich = UpdateSpec::one_client(42, 0, rich_blocks)
        .with_deletes(vec![(42, vec![(9, 1)])])
        .encode();
    let largest_client = UpdateSpec::one_client((1_u64 << 53) - 1, 0, paragraph_blocks()).encode();
    let any_at_limit = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Any(vec![AnySpec::Int((1_i64 << 53) - 1)]),
            "default",
        ))],
    )
    .encode();
    let skip_update = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::Skip {
                len: 1_000_000,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::root(ContentSpec::Text("x".into()), "default")),
        ],
    )
    .encode();
    let corpus: Vec<Vec<u8>> = vec![
        rich,
        largest_client,
        any_at_limit,
        skip_update,
        include_bytes!("fixtures/skip-merge-1-3.bin").to_vec(),
        include_bytes!("fixtures/skip-merge-1-3-5.bin").to_vec(),
    ];
    let started = std::time::Instant::now();
    for bytes in &corpus {
        for end in 0..=bytes.len() {
            let _ = WireUpdate::decode(&bytes[..end]);
        }
        for index in 0..bytes.len() {
            for flipped in [bytes[index] ^ 0xFF, 0x00, 0x80] {
                let mut mutated = bytes.clone();
                mutated[index] = flipped;
                let _ = WireUpdate::decode(&mutated);
            }
        }
    }
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "sweep took {:?}",
        started.elapsed()
    );
}
