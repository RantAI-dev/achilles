#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Hostile Docs updates through the room pipeline (W4-3): wire decode, then
//! `check_update`, apply, then `validate_changes`, exactly as the room does. Every update
//! is built with the shared test encoder from achilles-crdt, never as pasted hex. The six
//! blocker shapes from the lead review are first; each also arrives once with its place
//! inherited from an origin instead of written as an explicit parent.

#[path = "../../achilles-crdt/tests/support/encoder.rs"]
mod encoder;

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{ApplyError, ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate};
use achilles_doc_codec::{allowed_map_builds, reset_allowed_map_builds};
use achilles_docs::{DocsHandler, codec_runs, reset_codec_runs};
use encoder::{
    AnySpec, BlockSpec, ClientSpec, ContentSpec, RawBlock, UpdateSpec, deep_any_bytes,
    nested_elements, nested_via_origins,
};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, Transact, Update, XmlElementPrelim, XmlFragment, XmlTextPrelim};

const S: HandlerViolation = HandlerViolation::Structural;

/// One room: a document, its handler, and the state built from the document.
struct Room {
    handler: DocsHandler,
    doc: Doc,
    state: Box<dyn Any + Send>,
}

impl Room {
    fn new() -> Self {
        let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
        let handler = DocsHandler::new(pool);
        let doc = achilles_crdt::new_document();
        let state = handler.room_state(&doc);
        Self {
            handler,
            doc,
            state,
        }
    }

    /// The room pipeline for one update's bytes.
    fn run(&mut self, bytes: &[u8]) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        let wire = WireUpdate::decode(bytes).map_err(|_| S)?;
        self.handler
            .check_update(&self.doc, &wire, &mut *self.state)?;
        let mut recorder = ChangeRecorder::start(&self.doc, self.handler.roots());
        recorder
            .apply(&self.doc, Update::decode_v1(bytes).unwrap())
            .unwrap();
        let changes = recorder.finish();
        self.handler
            .validate_changes(&self.doc, &changes, &mut *self.state)
    }

    fn run_spec(&mut self, update: &UpdateSpec) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        self.run(&update.encode())
    }

    /// `check_update` alone, for assertions that name the stage that refuses.
    fn check_spec(&mut self, update: &UpdateSpec) -> Result<(), HandlerViolation> {
        let wire = WireUpdate::decode(&update.encode()).map_err(|_| S)?;
        self.handler
            .check_update(&self.doc, &wire, &mut *self.state)
            .map(drop)
    }
}

/// Asserts `check_update` refuses a one-block update from client 43 against `room`.
fn check_refuses(room: &mut Room, block: RawBlock) {
    let update = UpdateSpec::one_client(43, 0, vec![block]);
    assert_eq!(room.check_spec(&update), Err(S));
}

fn root_element(name: &str) -> RawBlock {
    RawBlock::item(BlockSpec::root(
        ContentSpec::TypeXmlElement(name.into()),
        "default",
    ))
}

fn xml_text(client: u64, clock: u32) -> RawBlock {
    RawBlock::item(BlockSpec::child((client, clock), ContentSpec::TypeXmlText))
}

fn text(client: u64, clock: u32, value: &str) -> RawBlock {
    RawBlock::item(BlockSpec::child(
        (client, clock),
        ContentSpec::Text(value.into()),
    ))
}

fn format(client: u64, clock: u32, key: &str, value_json: &str) -> RawBlock {
    RawBlock::item(BlockSpec::child(
        (client, clock),
        ContentSpec::Format {
            key: key.into(),
            value_json: value_json.into(),
        },
    ))
}

/// A room holding one accepted paragraph from client 42: element 0, XmlText 1, text 2..
fn room_with_paragraph() -> Room {
    let mut room = Room::new();
    assert_eq!(room.run_spec(&paragraph(42, "hi")), Ok(BTreeSet::new()));
    room
}

/// A paragraph holding one XmlText holding `value`, clocks 0, 1, 2.. for `client`.
fn paragraph(client: u64, value: &str) -> UpdateSpec {
    UpdateSpec::one_client(
        client,
        0,
        vec![
            root_element("paragraph"),
            xml_text(client, 0),
            text(client, 1, value),
        ],
    )
}

#[tokio::test]
async fn blocker1_format_in_the_root_then_a_script_element_is_refused() {
    let mut room = Room::new();
    let explicit = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::Format {
                    key: "bold".into(),
                    value_json: "{}".into(),
                },
                "default",
            )),
            root_element("script"),
        ],
    );
    assert_eq!(room.run_spec(&explicit), Err(S));
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(BlockSpec::inherited(
                (42, 0),
                ContentSpec::TypeXmlElement("script".into()),
            )),
        ],
    );
    assert_eq!(room.run_spec(&by_origin), Err(S));
    let format_by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(BlockSpec::inherited(
                (42, 0),
                ContentSpec::Format {
                    key: "bold".into(),
                    value_json: "{}".into(),
                },
            )),
        ],
    );
    assert_eq!(room.run_spec(&format_by_origin), Err(S));
    // With the origin in an item already in the document: a script element seated at the
    // root by its paragraph origin.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(BlockSpec::inherited(
            (42, 0),
            ContentSpec::TypeXmlElement("script".into()),
        )),
    );
}

#[tokio::test]
async fn blocker2_text_written_into_the_root_is_refused() {
    let mut room = Room::new();
    let explicit = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::Text("😀".into()),
            "default",
        ))],
    );
    assert_eq!(room.run_spec(&explicit), Err(S));
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(BlockSpec::inherited(
                (42, 0),
                ContentSpec::Text("😀".into()),
            )),
        ],
    );
    assert_eq!(room.run_spec(&by_origin), Err(S));
    // With the origin in the stored paragraph element, still seated at the root.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(BlockSpec::inherited(
            (42, 0),
            ContentSpec::Text("late".into()),
        )),
    );
}

#[tokio::test]
async fn blocker3_non_text_kinds_inside_an_xml_text_are_refused() {
    let cases: Vec<ContentSpec> = vec![
        ContentSpec::TypeOther(1),
        ContentSpec::Any(vec![AnySpec::Int(1)]),
        ContentSpec::Binary(vec![1]),
        ContentSpec::Json(vec!["1".into()]),
        ContentSpec::Doc,
        ContentSpec::Embed("{}".into()),
    ];
    for content in cases {
        let mut room = Room::new();
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element("paragraph"),
                xml_text(42, 0),
                RawBlock::item(BlockSpec::child((42, 1), content)),
            ],
        );
        assert_eq!(room.run_spec(&update), Err(S));
    }
    // With the place inherited from the text's own string item.
    let mut room = Room::new();
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            text(42, 1, "ab"),
            RawBlock::item(BlockSpec::inherited(
                (42, 2),
                ContentSpec::Any(vec![AnySpec::Int(1)]),
            )),
        ],
    );
    assert_eq!(room.run_spec(&by_origin), Err(S));
    // With the origin in the stored text item, seated in the stored XmlText.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(BlockSpec::inherited(
            (42, 2),
            ContentSpec::Any(vec![AnySpec::Int(1)]),
        )),
    );
}

#[tokio::test]
async fn blocker4_attributes_on_an_xml_text_are_refused() {
    let mut room = Room::new();
    let explicit = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            RawBlock::item(
                BlockSpec::child((42, 1), ContentSpec::Any(vec![AnySpec::Text("en".into())]))
                    .with_parent_sub("lang"),
            ),
        ],
    );
    assert_eq!(room.run_spec(&explicit), Err(S));
    let nested_map = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            RawBlock::item(
                BlockSpec::child((42, 1), ContentSpec::TypeOther(1)).with_parent_sub("data"),
            ),
        ],
    );
    assert_eq!(room.run_spec(&nested_map), Err(S));
    // Inherited, on its own: an `Any` whose origin is a plain text item of the XmlText.
    // Every block before it is valid, so the refusal is this block's alone.
    let mut room = Room::new();
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            text(42, 1, "ab"),
            RawBlock::item(BlockSpec::inherited(
                (42, 2),
                ContentSpec::Any(vec![AnySpec::Text("fr".into())]),
            )),
        ],
    );
    assert_eq!(room.check_spec(&by_origin), Err(S));
    // With the parent in the document: a keyed `Any` on the stored XmlText.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(
            BlockSpec::child((42, 1), ContentSpec::Any(vec![AnySpec::Text("en".into())]))
                .with_parent_sub("lang"),
        ),
    );
}

#[tokio::test]
async fn blocker5_a_format_with_a_parent_sub_is_refused() {
    let mut room = Room::new();
    let explicit = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(
                BlockSpec::child(
                    (42, 0),
                    ContentSpec::Format {
                        key: "bold".into(),
                        value_json: "{}".into(),
                    },
                )
                .with_parent_sub("data"),
            ),
        ],
    );
    assert_eq!(room.run_spec(&explicit), Err(S));
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(
                BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(1)]))
                    .with_parent_sub("level"),
            ),
            RawBlock::item(BlockSpec::inherited(
                (42, 1),
                ContentSpec::Format {
                    key: "bold".into(),
                    value_json: "{}".into(),
                },
            )),
        ],
    );
    assert_eq!(room.run_spec(&by_origin), Err(S));
    // On the root itself.
    let on_root = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(
            BlockSpec::root(ContentSpec::TypeXmlElement("paragraph".into()), "default")
                .with_parent_sub("k"),
        )],
    );
    assert_eq!(room.run_spec(&on_root), Err(S));
    // With the parent in the document: a format keyed on the stored paragraph element.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(
            BlockSpec::child(
                (42, 0),
                ContentSpec::Format {
                    key: "bold".into(),
                    value_json: "{}".into(),
                },
            )
            .with_parent_sub("data"),
        ),
    );
}

#[tokio::test]
async fn blocker6_trailing_and_malformed_formats_in_a_text_are_refused() {
    for (key, value_json) in [
        ("ychange", "{}"),
        ("bold", "\"yes\""),
        ("nosuchmark", "{}"),
        ("bold--hash", "{}"),
    ] {
        let mut room = Room::new();
        let update = UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element("paragraph"),
                xml_text(42, 0),
                text(42, 1, "x"),
                format(42, 1, key, value_json),
            ],
        );
        assert_eq!(room.run_spec(&update), Err(S), "{key} {value_json}");
    }
    // A trailing format arriving by origin instead of an explicit parent.
    let mut room = Room::new();
    let by_origin = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            text(42, 1, "x"),
            RawBlock::item(BlockSpec::inherited(
                (42, 2),
                ContentSpec::Format {
                    key: "ychange".into(),
                    value_json: "{}".into(),
                },
            )),
        ],
    );
    assert_eq!(room.run_spec(&by_origin), Err(S));
    // With the origin in the stored text item: the same trailing format, seated by the
    // document's own item instead of one in this update.
    let mut room = room_with_paragraph();
    check_refuses(
        &mut room,
        RawBlock::item(BlockSpec::inherited(
            (42, 2),
            ContentSpec::Format {
                key: "ychange".into(),
                value_json: "{}".into(),
            },
        )),
    );
}

#[tokio::test]
async fn a_refused_update_leaves_the_state_accepting_the_next_valid_one() {
    let mut room = Room::new();
    let hostile = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            RawBlock::item(BlockSpec::inherited(
                (42, 0),
                ContentSpec::TypeXmlElement("script".into()),
            )),
        ],
    );
    assert_eq!(room.run_spec(&hostile), Err(S));
    assert_eq!(room.run_spec(&paragraph(43, "clean")), Ok(BTreeSet::new()));
}

#[tokio::test]
async fn a_deeply_nested_any_is_refused_without_a_stack_overflow() {
    let mut room = Room::new();
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            RawBlock::item(BlockSpec::child(
                (42, 1),
                ContentSpec::AnyRaw {
                    count: 1,
                    bytes: deep_any_bytes(50_000),
                },
            )),
        ],
    );
    assert_eq!(room.run_spec(&update), Err(S));
}

#[tokio::test]
async fn fifty_thousand_nested_elements_with_the_top_deleted_are_refused() {
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&nested_elements(42, 50_000, true)),
        Err(HandlerViolation::TooDeep)
    );
}

#[tokio::test]
async fn ten_thousand_nested_elements_through_origins_are_refused() {
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&nested_via_origins(42, 10_000, true)),
        Err(HandlerViolation::TooDeep)
    );
}

#[tokio::test]
async fn wire_refusals_and_missing_predecessors_are_refused() {
    // Client id 2^53 + 1.
    let mut room = Room::new();
    let big_client = UpdateSpec::one_client((1_u64 << 53) + 1, 0, vec![root_element("paragraph")]);
    assert_eq!(room.run_spec(&big_client), Err(S));
    // Info bit 0x10.
    let mut room = Room::new();
    let bit4 = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(
            BlockSpec::root(ContentSpec::TypeXmlElement("paragraph".into()), "default")
                .with_info_extra(0x10),
        )],
    );
    assert_eq!(room.run_spec(&bit4), Err(S));
    // Skip block.
    let mut room = Room::new();
    let skip = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::Skip {
            len: 1,
            info_extra: 0,
        }],
    );
    assert_eq!(room.run_spec(&skip), Err(S));
    // Duplicate client.
    let mut room = Room::new();
    let entry = ClientSpec {
        client: 42,
        start_clock: 0,
        blocks: vec![root_element("paragraph")],
    };
    let duplicate = UpdateSpec {
        clients: vec![entry.clone(), entry],
        deletes: Vec::new(),
    };
    assert_eq!(room.run_spec(&duplicate), Err(S));
    // Trailing bytes.
    let mut room = Room::new();
    let mut trailing = paragraph(42, "x").encode();
    trailing.push(0);
    assert_eq!(room.run(&trailing), Err(S));
    // A clock of 2^31.
    let mut room = Room::new();
    let clock31 = UpdateSpec::one_client(42, 1_u32 << 31, vec![root_element("paragraph")]);
    assert_eq!(room.run_spec(&clock31), Err(S));
    // First clock above the known one.
    let mut room = Room::new();
    let gap = UpdateSpec::one_client(42, 5, vec![root_element("paragraph")]);
    assert_eq!(room.run_spec(&gap), Err(S));
    // Delete range past the known clocks.
    let mut room = Room::new();
    assert_eq!(room.run_spec(&paragraph(42, "hi")), Ok(BTreeSet::new()));
    let past = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(9, 1)])],
    };
    assert_eq!(room.run_spec(&past), Err(S));
}

#[tokio::test]
async fn a_cycle_of_origins_is_refused() {
    let mut room = Room::new();
    let update = UpdateSpec {
        clients: vec![
            ClientSpec {
                client: 42,
                start_clock: 0,
                blocks: vec![RawBlock::item(BlockSpec::inherited(
                    (43, 0),
                    ContentSpec::Text("a".into()),
                ))],
            },
            ClientSpec {
                client: 43,
                start_clock: 0,
                blocks: vec![RawBlock::item(BlockSpec::inherited(
                    (42, 0),
                    ContentSpec::Text("b".into()),
                ))],
            },
        ],
        deletes: Vec::new(),
    };
    assert_eq!(room.run_spec(&update), Err(S));
}

#[tokio::test]
async fn a_right_origin_under_another_parent_is_refused() {
    let mut room = Room::new();
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            root_element("paragraph"),
            xml_text(42, 0),
            xml_text(42, 1),
            RawBlock::item(
                BlockSpec::inherited((42, 2), ContentSpec::Text("x".into()))
                    .with_right_origin((42, 3)),
            ),
        ],
    );
    assert_eq!(room.run_spec(&update), Err(S));
}

#[tokio::test]
async fn a_live_multi_value_attribute_any_is_refused_by_check_update() {
    // A heading's `level` with two live values: the codec would accept the surviving
    // value, so only the grammar rule in `check_update` can refuse this.
    let attribute = |deletes: Vec<(u64, Vec<(u32, u32)>)>| {
        UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element("heading"),
                RawBlock::item(
                    BlockSpec::child(
                        (42, 0),
                        ContentSpec::Any(vec![AnySpec::Int(2), AnySpec::Int(3)]),
                    )
                    .with_parent_sub("level"),
                ),
            ],
        )
        .with_deletes(deletes)
    };
    let mut room = Room::new();
    assert_eq!(room.check_spec(&attribute(Vec::new())), Err(S));
    // With only its first value deleted, still live.
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute(vec![(42, vec![(1, 1)])])),
        Err(S)
    );
    // Wholly deleted in the same update passes the check and the whole pipeline, as an
    // honest overwritten attribute (the merged `[2, 3]` a client sends) does.
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute(vec![(42, vec![(1, 2)])])),
        Ok(())
    );
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&attribute(vec![(42, vec![(1, 2)])])),
        Ok(BTreeSet::new())
    );
}

fn room_with_deleted_paragraph() -> Room {
    let mut room = Room::new();
    assert_eq!(room.run_spec(&paragraph(42, "hi")), Ok(BTreeSet::new()));
    let delete = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(0, 4)])],
    };
    assert_eq!(room.run_spec(&delete), Ok(BTreeSet::new()));
    room
}

#[tokio::test]
async fn hostile_kinds_under_a_deleted_block_are_refused() {
    for content in [
        ContentSpec::TypeOther(9),
        ContentSpec::TypeOther(1),
        ContentSpec::TypeXmlElement("script".into()),
    ] {
        let mut room = room_with_deleted_paragraph();
        let update = UpdateSpec::one_client(
            43,
            0,
            vec![RawBlock::item(BlockSpec::child((42, 0), content))],
        );
        assert_eq!(room.run_spec(&update), Err(S));
    }
}

#[tokio::test]
async fn honest_writes_under_a_deleted_block_are_accepted() {
    // A paragraph's text under the deleted paragraph, by explicit parent.
    let mut room = room_with_deleted_paragraph();
    let xml_text_update = UpdateSpec::one_client(
        43,
        0,
        vec![RawBlock::item(BlockSpec::child(
            (42, 0),
            ContentSpec::TypeXmlText,
        ))],
    );
    assert_eq!(room.run_spec(&xml_text_update), Ok(BTreeSet::new()));
    // A string in that text, from another client again.
    let mut room = room_with_deleted_paragraph();
    let string_update = UpdateSpec::one_client(
        43,
        0,
        vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Text("late".into()),
        ))],
    );
    assert_eq!(room.run_spec(&string_update), Ok(BTreeSet::new()));
}

#[tokio::test]
async fn xml_text_under_a_deleted_leaf_element_is_refused_at_check() {
    // (42, 0) is the deleted paragraph. Its new image child sits in collected ground,
    // and the XmlText under that leaf must be refused there: a deleted element is
    // never converted, so nothing downstream would refuse it.
    let mut room = room_with_deleted_paragraph();
    let update = UpdateSpec::one_client(
        43,
        0,
        vec![
            RawBlock::item(BlockSpec::child(
                (42, 0),
                ContentSpec::TypeXmlElement("image".into()),
            )),
            RawBlock::item(BlockSpec::child((43, 0), ContentSpec::TypeXmlText)),
        ],
    );
    assert_eq!(room.check_spec(&update), Err(S));
}

#[tokio::test]
async fn xml_text_under_a_deleted_xml_text_is_refused_at_check() {
    // (43, 0) is a new XmlText under the deleted paragraph (42, 0), so collected. The
    // XmlText under it is collected too, and an XmlText never holds an XmlText, in
    // collected ground as anywhere else. Its parent is known from the update itself. A
    // parent already garbage-collected from the room, or a place whose neighbour claims
    // disagree, is unknown and stays accepted (see `GoneParent::Unknown`).
    let mut room = room_with_deleted_paragraph();
    let update = UpdateSpec::one_client(
        43,
        0,
        vec![
            RawBlock::item(BlockSpec::child((42, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child((43, 0), ContentSpec::TypeXmlText)),
        ],
    );
    assert_eq!(room.check_spec(&update), Err(S));
}

#[tokio::test]
async fn a_new_type_in_collected_ground_deleted_in_its_update_is_not_live() {
    // The new XmlText's own place is collected (its parent paragraph is deleted), so it
    // does not become a live text for its child even though the same update deletes the
    // XmlText: the Any child is checked in collected ground, where Any passes.
    let mut room = room_with_deleted_paragraph();
    let update = UpdateSpec::one_client(
        43,
        0,
        vec![
            RawBlock::item(BlockSpec::child((42, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child(
                (43, 0),
                ContentSpec::Any(vec![AnySpec::Int(1)]),
            )),
        ],
    )
    .with_deletes(vec![(43, vec![(0, 1)])]);
    assert_eq!(room.run_spec(&update), Ok(BTreeSet::new()));
}

#[tokio::test]
async fn marks_in_code_block_and_paragraph_texts() {
    let code_update = |trailing: Vec<RawBlock>| {
        let mut blocks = vec![root_element("codeBlock"), xml_text(42, 0), text(42, 1, "x")];
        blocks.extend(trailing);
        UpdateSpec::one_client(42, 0, blocks)
    };
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&code_update(vec![format(42, 1, "bold", "{}")])),
        Err(S)
    );
    let para_update = |trailing: Vec<RawBlock>| {
        let mut blocks = vec![root_element("paragraph"), xml_text(42, 0), text(42, 1, "x")];
        blocks.extend(trailing);
        UpdateSpec::one_client(42, 0, blocks)
    };
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&para_update(vec![format(42, 1, "bold", "{}")])),
        Ok(BTreeSet::new())
    );
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&para_update(vec![
            format(42, 1, "bold", "{}"),
            format(42, 1, "bold", "null"),
        ])),
        Ok(BTreeSet::new())
    );
    // A null for a key the schema does not know as a mark is refused even in a paragraph.
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&para_update(vec![format(42, 1, "nosuchmark", "null")])),
        Err(S)
    );
    // A null in a code block ends a mark and never becomes one: accepted for a known key,
    // refused for an unknown one, exactly as in a paragraph.
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&code_update(vec![format(42, 1, "bold", "null")])),
        Ok(BTreeSet::new())
    );
    let mut room = Room::new();
    assert_eq!(
        room.run_spec(&code_update(vec![format(42, 1, "nosuchmark", "null")])),
        Err(S)
    );
}

#[tokio::test]
async fn a_mark_seen_in_a_paragraph_does_not_pass_in_a_code_block_in_the_same_update() {
    // Paragraph first: its bold verdict must not carry into the code block after it.
    let mut room = Room::new();
    let paragraph_first = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            text(42, 1, "x"),
            format(42, 1, "bold", "{}"),
            root_element("codeBlock"),
            xml_text(42, 4),
            text(42, 5, "y"),
            format(42, 5, "bold", "{}"),
        ],
    );
    assert_eq!(room.run_spec(&paragraph_first), Err(S));
    // Code block first: refused there outright.
    let mut room = Room::new();
    let code_first = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("codeBlock"),
            xml_text(42, 0),
            text(42, 1, "y"),
            format(42, 1, "bold", "{}"),
            root_element("paragraph"),
            xml_text(42, 4),
            text(42, 5, "x"),
            format(42, 5, "bold", "{}"),
        ],
    );
    assert_eq!(room.run_spec(&code_first), Err(S));
}

#[tokio::test]
async fn a_partly_known_block_is_seated_by_its_known_half() {
    // Accepted when the resent block names the right parent.
    let mut room = Room::new();
    assert_eq!(room.run_spec(&paragraph(42, "hel")), Ok(BTreeSet::new()));
    let resent = UpdateSpec::one_client(
        42,
        2,
        vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Text("hello".into()),
        ))],
    );
    assert_eq!(room.run_spec(&resent), Ok(BTreeSet::new()));
    // Refused when it names another parent.
    let mut room = Room::new();
    let two_paragraphs = UpdateSpec::one_client(
        42,
        0,
        vec![
            root_element("paragraph"),
            xml_text(42, 0),
            text(42, 1, "hel"),
            root_element("paragraph"),
            xml_text(42, 5),
        ],
    );
    assert_eq!(room.run_spec(&two_paragraphs), Ok(BTreeSet::new()));
    let wrong_parent = UpdateSpec::one_client(
        42,
        2,
        vec![RawBlock::item(BlockSpec::child(
            (42, 6),
            ContentSpec::Text("hello".into()),
        ))],
    );
    // `check_update` itself refuses, on the tail claim: with the tail rule removed this
    // check passes and the refusal only surfaces later in the pipeline.
    assert_eq!(room.check_spec(&wrong_parent), Err(S));
}

#[tokio::test]
async fn a_partly_known_collected_block_with_a_live_origin_is_refused() {
    let mut room = Room::new();
    let base = UpdateSpec {
        clients: vec![
            ClientSpec {
                client: 42,
                start_clock: 0,
                blocks: vec![
                    root_element("paragraph"),
                    xml_text(42, 0),
                    text(42, 1, "hel"),
                ],
            },
            ClientSpec {
                client: 44,
                start_clock: 0,
                blocks: vec![
                    root_element("paragraph"),
                    xml_text(44, 0),
                    text(44, 1, "live"),
                ],
            },
        ],
        deletes: Vec::new(),
    };
    assert_eq!(room.run_spec(&base), Ok(BTreeSet::new()));
    let delete = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(0, 5)])],
    };
    assert_eq!(room.run_spec(&delete), Ok(BTreeSet::new()));
    let resent = UpdateSpec::one_client(
        42,
        2,
        vec![RawBlock::item(BlockSpec::inherited(
            (44, 2),
            ContentSpec::Text("hello".into()),
        ))],
    );
    assert_eq!(room.run_spec(&resent), Err(S));
}

#[tokio::test]
async fn a_known_non_type_parent_is_collected_at_the_check_and_refused_by_the_apply() {
    let mut room = Room::new();
    assert_eq!(room.run_spec(&paragraph(42, "hi")), Ok(BTreeSet::new()));
    // The paragraph's text item (clock 2) named as an explicit parent: it is known and
    // not a live branch, so the check seats the item in collected ground, where a string
    // passes the vocabulary. yrs itself refuses the apply, without panicking.
    let hostile = UpdateSpec::one_client(
        43,
        0,
        vec![RawBlock::item(BlockSpec::child(
            (42, 2),
            ContentSpec::Text("x".into()),
        ))],
    );
    let bytes = hostile.encode();
    let wire = WireUpdate::decode(&bytes).unwrap();
    assert_eq!(
        room.handler
            .check_update(&room.doc, &wire, &mut *room.state)
            .map(drop),
        Ok(())
    );
    let mut recorder = ChangeRecorder::start(&room.doc, room.handler.roots());
    assert_eq!(
        recorder.apply(&room.doc, Update::decode_v1(&bytes).unwrap()),
        Err(ApplyError::Refused)
    );
}

#[tokio::test]
async fn a_doc_element_is_refused_by_check_update() {
    // "doc" is the schema's root node name, never an element name.
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&UpdateSpec::one_client(42, 0, vec![root_element("doc")])),
        Err(S)
    );
    assert_eq!(
        room.check_spec(&UpdateSpec::one_client(42, 0, vec![root_element("text")])),
        Err(S)
    );
}

#[tokio::test]
async fn a_bigint_any_is_refused_by_check_update() {
    let attr = |content: ContentSpec| {
        UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element("heading"),
                RawBlock::item(BlockSpec::child((42, 0), content).with_parent_sub("level")),
            ],
        )
    };
    // Directly, nested in an array, and nested in a map: `check_update` refuses each.
    for content in [
        ContentSpec::Any(vec![AnySpec::BigInt(2)]),
        ContentSpec::Any(vec![AnySpec::Array(vec![AnySpec::BigInt(2)])]),
        ContentSpec::Any(vec![AnySpec::Map(vec![("k".into(), AnySpec::BigInt(2))])]),
    ] {
        let mut room = Room::new();
        assert_eq!(room.check_spec(&attr(content)), Err(S));
    }
    // In the gone slot too: an `Any` under a deleted paragraph.
    let mut room = room_with_paragraph();
    let delete = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(0, 4)])],
    };
    assert_eq!(room.run_spec(&delete), Ok(BTreeSet::new()));
    check_refuses(
        &mut room,
        RawBlock::item(BlockSpec::child(
            (42, 0),
            ContentSpec::Any(vec![AnySpec::BigInt(2)]),
        )),
    );
}

#[tokio::test]
async fn thousands_of_spellings_of_one_format_value_are_accepted() {
    // One parsed value, many JSON spellings: the verdict cache runs on the parsed
    // value, so none of these re-runs the codec and all are accepted.
    let spellings = ["{}", "{ }", " { } ", "{\n}", "{  }", "\t{}\t"];
    let mut blocks = vec![root_element("paragraph"), xml_text(42, 0), text(42, 1, "x")];
    for i in 0..5_000 {
        blocks.push(format(42, 1, "bold", spellings[i % spellings.len()]));
    }
    let update = UpdateSpec::one_client(42, 0, blocks);
    let mut room = Room::new();
    reset_codec_runs();
    assert_eq!(room.run_spec(&update), Ok(BTreeSet::new()));
    // One parsed value means one codec run, however many spellings arrived.
    assert_eq!(codec_runs(), 1);
}

#[tokio::test]
async fn an_xml_text_under_a_leaf_element_is_refused_by_check_update() {
    // Empty or not, and deleted in the same update or not: the grammar slot refuses an
    // XmlText under an element whose schema content holds no inline text.
    for name in ["image", "horizontalRule"] {
        let empty = UpdateSpec::one_client(42, 0, vec![root_element(name), xml_text(42, 0)]);
        let mut room = Room::new();
        assert_eq!(room.check_spec(&empty), Err(S), "{name} empty");
        let nonempty = UpdateSpec::one_client(
            42,
            0,
            vec![root_element(name), xml_text(42, 0), text(42, 1, "x")],
        );
        let mut room = Room::new();
        assert_eq!(room.check_spec(&nonempty), Err(S), "{name} nonempty");
        let deleted = UpdateSpec::one_client(42, 0, vec![root_element(name), xml_text(42, 0)])
            .with_deletes(vec![(42, vec![(0, 1)])]);
        let mut room = Room::new();
        assert_eq!(room.check_spec(&deleted), Err(S), "{name} deleted");
    }
}

#[tokio::test]
async fn many_empty_xml_texts_count_toward_the_node_budget() {
    // 200,001 empty texts in one paragraph: each counts as a node, so the budget
    // refuses the block instead of reading the paragraph as one node.
    let mut blocks = Vec::with_capacity(200_002);
    blocks.push(root_element("paragraph"));
    for _ in 0..200_001 {
        blocks.push(xml_text(42, 0));
    }
    let update = UpdateSpec::one_client(42, 0, blocks);
    let mut room = Room::new();
    assert_eq!(room.run_spec(&update), Err(HandlerViolation::TooManyNodes));
}

#[tokio::test]
async fn a_paragraph_emptied_by_deleting_its_text_is_accepted() {
    // The empty XmlText y-prosemirror leaves behind is honest: deleting all the text
    // of a paragraph, then writing into that same text again, both pass.
    let mut room = room_with_paragraph();
    let delete = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(2, 2)])],
    };
    assert_eq!(room.run_spec(&delete), Ok(BTreeSet::new()));
    let mut rebuilt = room.handler.room_state(&room.doc);
    let empty = WireUpdate::decode(&[0, 0]).unwrap();
    assert_eq!(
        room.handler
            .check_update(&room.doc, &empty, &mut *rebuilt)
            .map(drop),
        Ok(())
    );
    let rewrite = UpdateSpec::one_client(
        43,
        0,
        vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Text("again".into()),
        ))],
    );
    assert_eq!(room.run_spec(&rewrite), Ok(BTreeSet::new()));
}

#[tokio::test]
async fn a_text_element_embedded_in_a_text_is_refused_by_check_update() {
    // "text" is the schema's inline leaf for runs, never an element name: embedding
    // one in a paragraph's XmlText is refused, also when deleted in the same update.
    let embedded = |deletes: Vec<(u64, Vec<(u32, u32)>)>| {
        UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element("paragraph"),
                xml_text(42, 0),
                RawBlock::item(BlockSpec::child(
                    (42, 1),
                    ContentSpec::TypeXmlElement("text".into()),
                )),
            ],
        )
        .with_deletes(deletes)
    };
    let mut room = Room::new();
    assert_eq!(room.check_spec(&embedded(Vec::new())), Err(S));
    let mut room = Room::new();
    assert_eq!(room.check_spec(&embedded(vec![(42, vec![(2, 1)])])), Err(S));
}

#[tokio::test]
async fn an_unknown_attribute_key_is_refused_by_check_update() {
    // Only keys the schema defines for the element pass, deleted in the same update
    // or not; a defined key passes.
    let attribute = |element: &str, key: &str, deletes: Vec<(u64, Vec<(u32, u32)>)>| {
        UpdateSpec::one_client(
            42,
            0,
            vec![
                root_element(element),
                RawBlock::item(
                    BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(2)]))
                        .with_parent_sub(key),
                ),
            ],
        )
        .with_deletes(deletes)
    };
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute("heading", "bogus", Vec::new())),
        Err(S)
    );
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute("paragraph", "level", Vec::new())),
        Err(S)
    );
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute("heading", "bogus", vec![(42, vec![(0, 1)])])),
        Err(S)
    );
    let mut room = Room::new();
    assert_eq!(
        room.check_spec(&attribute("heading", "level", Vec::new())),
        Ok(())
    );
}

#[tokio::test]
async fn a_huge_key_on_a_deleted_paragraph_before_chained_items_is_refused() {
    // The review sequence: a 300 KB attribute key on a deleted paragraph, then 1,000
    // items chained by origin. The key-length cap refuses it at the check, before
    // anything can hash the parent map per item.
    let mut room = room_with_deleted_paragraph();
    let mut blocks = vec![RawBlock::item(
        BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(1)]))
            .with_parent_sub(&"k".repeat(300_000)),
    )];
    for clock in 1..1_000_u32 {
        blocks.push(RawBlock::item(BlockSpec::inherited(
            (43, clock - 1),
            ContentSpec::Text("x".into()),
        )));
    }
    let update = UpdateSpec::one_client(43, 0, blocks);
    assert_eq!(room.check_spec(&update), Err(S));
}

#[tokio::test]
async fn thirty_thousand_distinct_link_formats_build_no_allowed_map_after_warm_up() {
    // Distinct valid link values each run the codec once, but the schema's
    // allowed-child map is the codec's per-process cache: after a warm-up check
    // builds it, a second check builds it zero times. Building it per check
    // would read 1 here, so this fails if the grammar goes back to that.
    let mut blocks = vec![root_element("paragraph"), xml_text(42, 0), text(42, 1, "x")];
    for i in 0..30_000_u32 {
        blocks.push(format(
            42,
            1,
            "link",
            &format!("{{\"href\":\"https://example.com/k{i}\"}}"),
        ));
    }
    let update = UpdateSpec::one_client(42, 0, blocks);
    let mut room = Room::new();
    // Warm-up: the first check builds the codec's per-process map.
    assert_eq!(room.check_spec(&update), Ok(()));
    reset_allowed_map_builds();
    assert_eq!(room.check_spec(&update), Ok(()));
    assert_eq!(
        allowed_map_builds(),
        0,
        "builds after warm-up: {}",
        allowed_map_builds()
    );
}

#[tokio::test]
async fn room_state_build_poisons_a_byte_offset_document() {
    // A document counting offsets in bytes (yrs::Doc::new()) is poisoned at build:
    // every later check refuses, exactly as for skip_gc.
    let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
    let handler = DocsHandler::new(pool);
    let doc = Doc::new();
    {
        let fragment = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
    }
    let mut state = handler.room_state(&doc);
    let wire = WireUpdate::decode(&paragraph(43, "x").encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut *state), Err(S));
}
