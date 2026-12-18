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

use achilles_crdt::{Wid, WireContent, WireError, WireParent, WireTypeRef, WireUpdate};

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
    // 2^53 is past the largest canonical varuint, so the integer bound refuses it before
    // the client-id bound is even reached.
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
    let skip = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0,
        }],
    );
    assert_eq!(
        WireUpdate::decode(&skip.encode()),
        Err(WireError::SkipBlock)
    );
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
    // XmlHook (5), Doc (9) and undefined (15) cannot be read back by Yjs: refused here.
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
    // n^2 / 2 entry comparisons per lookup kind) and the test does not finish, while
    // the indexed version finishes in well under a second.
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
    let decoded = WireUpdate::decode(&update.encode()).unwrap();
    assert_eq!(decoded.clients.len(), 50_000);
    assert_eq!(decoded.delete_set.len(), 50_000);
    for client in 1..=50_000_u64 {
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
}
