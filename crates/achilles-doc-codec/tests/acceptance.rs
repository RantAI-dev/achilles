//! Lead-written acceptance tests for `achilles-doc-codec` (W4-5).
//! Covers schema loading, URL/blob rules, Full & Local validation, TableMap DoS guards,
//! stack-safe Markdown codec & golden fixtures, sanitizer, Y-tree projection, and extractors.
//! Do not weaken or delete these tests to get green.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use std::collections::{BTreeMap, BTreeSet};

use achilles_doc_codec::{
    ChecklistItem, CodecError, ImageExportMode, MAX_IMPORT_BYTES, MAX_VIOLATIONS,
    MarkdownExportOptions, PmMark, PmNode, Repairs, ViolationKind, YAny, YNode, YRun, blob_refs,
    blob_refs_y, checklist, markdown_to_pm, mentions, normalize_doc, parse_blob_ref, parse_pm_json,
    parse_pm_json_with_limit, parse_schema_manifest, plain_text, pm_to_markdown,
    pm_to_markdown_with_options, sanitize_fragment, sanitize_pm, schema, validate_doc,
    validate_fragment, validate_url, validate_y_element, validate_y_fragment, y_stats, y_to_pm,
};
use serde_json::{Value, json};

const MARKDOWN_FIXTURE: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/doc-markdown-cases.json");
const VALIDATE_FIXTURE: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/doc-validate-cases.json");
const EXTRACT_FIXTURE: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/doc-extract-cases.json");
const Y_FIXTURE: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/doc-y-cases.json");

fn p(text: &str) -> PmNode {
    PmNode {
        kind: "paragraph".into(),
        attrs: BTreeMap::new(),
        content: if text.is_empty() {
            vec![]
        } else {
            vec![PmNode {
                kind: "text".into(),
                attrs: BTreeMap::new(),
                content: vec![],
                text: Some(text.into()),
                marks: vec![],
            }]
        },
        text: None,
        marks: vec![],
    }
}

fn doc(content: Vec<PmNode>) -> PmNode {
    PmNode {
        kind: "doc".into(),
        attrs: BTreeMap::new(),
        content,
        text: None,
        marks: vec![],
    }
}

#[test]
fn manifest_loads_and_matches_expected_shape() {
    let s = schema().expect("embedded manifest must load");
    assert_eq!(s.version, 1);
    assert_eq!(s.root_fragment, "default");
    assert_eq!(s.top_node, "doc");
    assert_eq!(s.nodes.len(), 19);
    assert_eq!(s.marks.len(), 6);
    assert_eq!(
        s.mark_order,
        vec!["link", "bold", "italic", "strike", "underline", "code"]
    );
    assert_eq!(s.limits.max_import_bytes, MAX_IMPORT_BYTES);
    assert_eq!(s.limits.max_depth, 32);
    assert_eq!(s.limits.max_textblock_bytes, 65_536);
    assert_eq!(s.limits.max_textblock_bytes_local, 131_072);
    assert_eq!(s.limits.max_table_rows, 500);
    assert_eq!(s.limits.max_table_cols, 50);
    assert_eq!(s.yjs.embeds_in_text, "reject");
    assert!(!s.yjs.allow_hashed_mark_keys);
    assert!(s.yjs.forbidden_format_keys.contains(&"ychange".to_string()));
}

#[test]
fn manifest_rejects_unsupported_content_expression_syntax() {
    assert!(parse_schema_manifest(achilles_doc_codec::SCHEMA_JSON).is_ok());
    let mut bad: Value = serde_json::from_str(achilles_doc_codec::SCHEMA_JSON).unwrap();
    bad["nodes"]["doc"]["content"] = json!("block{2,4}");
    let err = parse_schema_manifest(&bad.to_string()).unwrap_err();
    assert!(matches!(err, CodecError::Manifest));
    assert_eq!(err.api_error_code(), "internal");
}

#[test]
fn parse_pm_json_enforces_512kib_boundary_and_denies_unknown_fields() {
    let prefix =
        br#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""#;
    let suffix = br#""}]}]}"#;
    let exact_fill = MAX_IMPORT_BYTES - prefix.len() - suffix.len();
    let mut exact = Vec::with_capacity(MAX_IMPORT_BYTES);
    exact.extend_from_slice(prefix);
    exact.resize(prefix.len() + exact_fill, b'a');
    exact.extend_from_slice(suffix);
    assert_eq!(exact.len(), MAX_IMPORT_BYTES);
    assert!(parse_pm_json(&exact).is_ok());

    let mut over = exact.clone();
    over.insert(prefix.len(), b'a');
    assert_eq!(over.len(), MAX_IMPORT_BYTES + 1);
    let err = parse_pm_json(&over).unwrap_err();
    assert_eq!(
        err,
        CodecError::TooLarge {
            limit: MAX_IMPORT_BYTES,
            actual: MAX_IMPORT_BYTES + 1
        }
    );
    assert_eq!(err.api_error_code(), "payload_too_large");

    assert!(parse_pm_json_with_limit(&over, MAX_IMPORT_BYTES + 1).is_ok());

    let unknown_field =
        br#"{"type":"doc","secret":"TOP_SECRET_VALUE","content":[{"type":"paragraph"}]}"#;
    let err = parse_pm_json(unknown_field).unwrap_err();
    assert!(matches!(err, CodecError::Json));
    assert_eq!(err.api_error_code(), "invalid_request");
    assert!(!err.to_string().contains("TOP_SECRET_VALUE"));
}

#[test]
fn url_allowlist_matches_all_fixture_cases_and_max_len() {
    let fixture: Value = serde_json::from_str(VALIDATE_FIXTURE).unwrap();
    let cases = fixture["urlCases"].as_array().unwrap();
    assert!(cases.len() >= 20);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let url = c["url"].as_str().unwrap();
        let ok = c["ok"].as_bool().unwrap();
        let got = validate_url(url);
        assert_eq!(
            got.is_ok(),
            ok,
            "url case '{name}' ({url:?}): expected ok={ok}, got {got:?}"
        );
    }
    let long_ok = format!("https://example.com/{}", "a".repeat(2048 - 20));
    assert_eq!(long_ok.len(), 2048);
    assert!(validate_url(&long_ok).is_ok());
    let long_bad = format!("{long_ok}a");
    assert!(validate_url(&long_bad).is_err());
}

#[test]
fn parse_blob_ref_accepts_only_canonical_lowercase_uuid_path() {
    let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    assert_eq!(parse_blob_ref(&format!("/v1/blobs/{id}")), Some(id));
    assert_eq!(
        parse_blob_ref("/v1/blobs/0193B2C4-7A1E-7C3F-9D2A-5E8F1B6C4D90"),
        None
    );
    assert_eq!(parse_blob_ref(&format!("/v1/blobs/{id}?raw=1")), None);
    assert_eq!(parse_blob_ref(&format!("/v1/blobs/{id}#frag")), None);
    assert_eq!(parse_blob_ref(&format!("/v1/blobs/../{id}")), None);
    assert_eq!(
        parse_blob_ref(&format!("https://example.com/v1/blobs/{id}")),
        None
    );
}

#[test]
fn validate_doc_matches_all_fixture_cases() {
    let fixture: Value = serde_json::from_str(VALIDATE_FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 15);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let node: PmNode = serde_json::from_value(c["input"].clone()).unwrap();
        let expect_ok = c["expect"]["ok"].as_bool().unwrap();
        let res = validate_doc(&node);
        if expect_ok {
            assert!(res.is_ok(), "validate case '{name}' failed: {res:?}");
        } else {
            let errs = res.expect_err(&format!("validate case '{name}' unexpectedly passed"));
            let want = &c["expect"]["violation"];
            let want_path: Vec<usize> = serde_json::from_value(want["path"].clone()).unwrap();
            let got = &errs.0[0];
            assert_eq!(got.path, want_path, "case '{name}' path mismatch: {errs:?}");
            let got_json = serde_json::to_value(&got.kind).unwrap();
            assert_eq!(
                got_json["type"], want["type"],
                "case '{name}' kind mismatch: got {got_json}, want {want}"
            );
            if let Some(attr) = want.get("attr") {
                assert_eq!(got_json["attr"], *attr, "case '{name}' attr mismatch");
            }
            if let Some(parent) = want.get("parent") {
                assert_eq!(got_json["parent"], *parent, "case '{name}' parent mismatch");
            }
        }
    }
}

#[test]
fn validate_doc_enforces_depth_textblock_bytes_tablemap_rowspan_and_violation_cap() {
    // Depth 32 passes, depth 33 fails.
    fn nested_blockquotes(depth: usize) -> PmNode {
        let mut inner = p("leaf");
        for _ in 0..depth.saturating_sub(1) {
            inner = PmNode {
                kind: "blockquote".into(),
                attrs: BTreeMap::new(),
                content: vec![inner],
                text: None,
                marks: vec![],
            };
        }
        doc(vec![inner])
    }
    assert!(validate_doc(&nested_blockquotes(32)).is_ok());
    let err = validate_doc(&nested_blockquotes(33)).unwrap_err();
    assert!(err.0.iter().any(|v| v.kind == ViolationKind::TooDeep));

    // Textblock bytes: 65536 passes (even split across two text nodes), 65537 fails.
    let ok_tb = doc(vec![PmNode {
        kind: "paragraph".into(),
        attrs: BTreeMap::new(),
        content: vec![
            PmNode {
                kind: "text".into(),
                attrs: BTreeMap::new(),
                content: vec![],
                text: Some("a".repeat(32_768)),
                marks: vec![],
            },
            PmNode {
                kind: "text".into(),
                attrs: BTreeMap::new(),
                content: vec![],
                text: Some("b".repeat(32_768)),
                marks: vec![PmMark {
                    kind: "bold".into(),
                    attrs: BTreeMap::new(),
                }],
            },
        ],
        text: None,
        marks: vec![],
    }]);
    assert!(validate_doc(&ok_tb).is_ok());
    let mut bad_tb = ok_tb;
    bad_tb.content[0].content[1].text = Some("b".repeat(32_769));
    let err = validate_doc(&bad_tb).unwrap_err();
    assert!(err.0.iter().any(|v| v.kind == ViolationKind::TextTooLong));

    // TableMap rowspan occupancy attack: 60 rows, each with 2 cells having rowspan=60
    // (row 0 occupies cols 0..2 for rows 0..60, row 1 occupies cols 2..4, ..., row 25 exceeds 50 cols!).
    let mut rows = Vec::new();
    for r in 0..60 {
        let rem = (60 - r) as i64;
        let mut cell_attrs = BTreeMap::new();
        cell_attrs.insert("colspan".into(), json!(1));
        cell_attrs.insert("rowspan".into(), json!(rem));
        cell_attrs.insert("colwidth".into(), Value::Null);
        cell_attrs.insert("align".into(), Value::Null);
        let cell = PmNode {
            kind: "tableCell".into(),
            attrs: cell_attrs,
            content: vec![p("")],
            text: None,
            marks: vec![],
        };
        rows.push(PmNode {
            kind: "tableRow".into(),
            attrs: BTreeMap::new(),
            content: vec![cell.clone(), cell],
            text: None,
            marks: vec![],
        });
    }
    let attack_doc = doc(vec![PmNode {
        kind: "table".into(),
        attrs: BTreeMap::new(),
        content: rows,
        text: None,
        marks: vec![],
    }]);
    let err = validate_doc(&attack_doc).unwrap_err();
    assert!(err.0.iter().any(|v| v.kind == ViolationKind::TableTooLarge));

    // Violation cap at 32.
    let many_bad = doc((0..50)
        .map(|_| PmNode {
            kind: "unknownNode".into(),
            attrs: BTreeMap::new(),
            content: vec![],
            text: None,
            marks: vec![],
        })
        .collect());
    let errs = validate_doc(&many_bad).unwrap_err();
    assert_eq!(errs.0.len(), MAX_VIOLATIONS);

    // Non-text node carrying text or marks fails; text node carrying content fails.
    let bad_non_text = doc(vec![PmNode {
        kind: "paragraph".into(),
        attrs: BTreeMap::new(),
        content: vec![],
        text: Some("illegal".into()),
        marks: vec![],
    }]);
    assert!(validate_doc(&bad_non_text).is_err());
    let bad_text_content = doc(vec![PmNode {
        kind: "paragraph".into(),
        attrs: BTreeMap::new(),
        content: vec![PmNode {
            kind: "text".into(),
            attrs: BTreeMap::new(),
            content: vec![p("nested")],
            text: Some("hi".into()),
            marks: vec![],
        }],
        text: None,
        marks: vec![],
    }]);
    assert!(validate_doc(&bad_text_content).is_err());
}

#[test]
fn markdown_golden_fixtures_round_trip_and_idempotency() {
    let fixture: Value = serde_json::from_str(MARKDOWN_FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 18);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let md_in = c["input"]["markdown"].as_str().unwrap();
        let lossy = c["lossy"].as_bool().unwrap();
        let parsed = markdown_to_pm(md_in)
            .unwrap_or_else(|e| panic!("case '{name}' markdown_to_pm failed: {e}"));
        validate_doc(&parsed).unwrap_or_else(|e| panic!("case '{name}' parsed doc invalid: {e:?}"));

        let want_pm: PmNode = serde_json::from_value(c["expect"]["pm"].clone()).unwrap();
        assert_eq!(parsed, want_pm, "case '{name}' PM mismatch");

        let exported1 = pm_to_markdown(&parsed)
            .unwrap_or_else(|e| panic!("case '{name}' pm_to_markdown failed: {e}"));
        if let Some(want_md) = c["expect"].get("markdown").and_then(Value::as_str) {
            assert_eq!(
                exported1, want_md,
                "case '{name}' exported markdown mismatch"
            );
        }

        // Fixpoint idempotency check
        let reparsed = markdown_to_pm(&exported1)
            .unwrap_or_else(|e| panic!("case '{name}' reparse failed: {e}"));
        let exported2 = pm_to_markdown(&reparsed)
            .unwrap_or_else(|e| panic!("case '{name}' second export failed: {e}"));
        assert_eq!(
            exported2, exported1,
            "case '{name}' markdown export is not idempotent"
        );
        if !lossy {
            assert_eq!(
                reparsed, parsed,
                "non-lossy case '{name}' PM changed after round-trip"
            );
        }
    }
}

#[test]
fn markdown_512kib_cap_stack_safety_and_export_edge_cases() {
    // 512 KiB exact ok (split into paragraphs under 64 KiB each), 512 KiB + 1 rejected with TooLarge.
    let para = format!("{}\n\n", "a".repeat(32_000));
    let mut exact = String::with_capacity(MAX_IMPORT_BYTES);
    while exact.len() + para.len() <= MAX_IMPORT_BYTES {
        exact.push_str(&para);
    }
    let rem = MAX_IMPORT_BYTES - exact.len();
    exact.push_str(&"b".repeat(rem));
    assert_eq!(exact.len(), MAX_IMPORT_BYTES);
    assert!(markdown_to_pm(&exact).is_ok());

    let mut over = exact;
    over.push('c');
    assert_eq!(over.len(), MAX_IMPORT_BYTES + 1);
    assert_eq!(
        markdown_to_pm(&over).unwrap_err(),
        CodecError::TooLarge {
            limit: MAX_IMPORT_BYTES,
            actual: MAX_IMPORT_BYTES + 1
        }
    );

    // Adversarial nesting: 100k `>`, 100k `- `, 100k `[`, and 512 KiB of `- a\n`.
    // Must not stack overflow and must fail cleanly with Schema error where limits are exceeded.
    let deep_quotes = "> ".repeat(100_000);
    let err = markdown_to_pm(&deep_quotes).unwrap_err();
    assert!(matches!(err, CodecError::Schema(_)));

    let deep_lists = "- ".repeat(100_000);
    let err = markdown_to_pm(&deep_lists).unwrap_err();
    assert!(matches!(err, CodecError::Schema(_)));

    let many_brackets = "[".repeat(100_000);
    // 100k `[` is a single textblock > 65536 bytes -> rejected cleanly without stack overflow.
    assert!(matches!(
        markdown_to_pm(&many_brackets),
        Err(CodecError::Schema(_))
    ));

    let many_items = "- a\n".repeat(120_000); // 480 KiB, ~360k nodes -> aborted eagerly at maxNodes.
    assert!(matches!(
        markdown_to_pm(&many_items),
        Err(CodecError::Schema(_))
    ));

    // >64 KiB single codeBlock fails with Schema(TextTooLong).
    let big_code = format!("```\n{}\n```", "x".repeat(70_000));
    assert!(matches!(
        markdown_to_pm(&big_code),
        Err(CodecError::Schema(_))
    ));

    // >50-column GFM table fails with Schema(TableTooLarge).
    let header = format!(
        "|{}|",
        (0..55)
            .map(|i| format!("c{i}"))
            .collect::<Vec<_>>()
            .join("|")
    );
    let sep = format!("|{}|", (0..55).map(|_| "---").collect::<Vec<_>>().join("|"));
    let row = format!("|{}|", (0..55).map(|_| "v").collect::<Vec<_>>().join("|"));
    let wide_table = format!("{header}\n{sep}\n{row}");
    assert!(matches!(
        markdown_to_pm(&wide_table),
        Err(CodecError::Schema(_))
    ));

    // Export edge cases: hardBreak in heading, trailing hardBreak, literal \n in paragraph text,
    // underline dropped, mention exported, image AltText mode.
    let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    let mut edge_doc = doc(vec![
        PmNode {
            kind: "heading".into(),
            attrs: BTreeMap::from([("level".into(), json!(1))]),
            content: vec![
                PmNode {
                    kind: "text".into(),
                    attrs: BTreeMap::new(),
                    content: vec![],
                    text: Some("Head".into()),
                    marks: vec![],
                },
                PmNode {
                    kind: "hardBreak".into(),
                    attrs: BTreeMap::new(),
                    content: vec![],
                    text: None,
                    marks: vec![],
                },
                PmNode {
                    kind: "text".into(),
                    attrs: BTreeMap::new(),
                    content: vec![],
                    text: Some("Line2".into()),
                    marks: vec![],
                },
            ],
            text: None,
            marks: vec![],
        },
        PmNode {
            kind: "paragraph".into(),
            attrs: BTreeMap::new(),
            content: vec![
                PmNode {
                    kind: "text".into(),
                    attrs: BTreeMap::new(),
                    content: vec![],
                    text: Some("a\nb ".into()),
                    marks: vec![PmMark {
                        kind: "underline".into(),
                        attrs: BTreeMap::new(),
                    }],
                },
                PmNode {
                    kind: "mention".into(),
                    attrs: BTreeMap::from([
                        ("id".into(), json!(id)),
                        ("label".into(), json!("Alice")),
                        ("mentionSuggestionChar".into(), json!("@")),
                    ]),
                    content: vec![],
                    text: None,
                    marks: vec![],
                },
                PmNode {
                    kind: "hardBreak".into(),
                    attrs: BTreeMap::new(),
                    content: vec![],
                    text: None,
                    marks: vec![],
                },
            ],
            text: None,
            marks: vec![],
        },
        PmNode {
            kind: "image".into(),
            attrs: BTreeMap::from([
                ("src".into(), json!(format!("/v1/blobs/{id}"))),
                ("alt".into(), json!("Architecture")),
                ("title".into(), Value::Null),
                ("width".into(), Value::Null),
                ("height".into(), Value::Null),
            ]),
            content: vec![],
            text: None,
            marks: vec![],
        },
    ]);
    normalize_doc(&mut edge_doc);
    let md_default = pm_to_markdown(&edge_doc).unwrap();
    assert!(md_default.starts_with("# Head Line2\n\n"));
    assert!(md_default.contains("a b @Alice"));
    assert!(!md_default.contains("@Alice\\"));
    assert!(md_default.contains(&format!("![Architecture](/v1/blobs/{id})")));

    let md_alt = pm_to_markdown_with_options(
        &edge_doc,
        MarkdownExportOptions {
            image_mode: ImageExportMode::AltText,
        },
    )
    .unwrap();
    assert!(!md_alt.contains("/v1/blobs/"));
    assert!(md_alt.contains("Architecture"));
}

#[test]
fn y_tree_local_validation_and_y_to_pm_match_all_fixture_cases() {
    let fixture: Value = serde_json::from_str(Y_FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 8);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let nodes: Vec<YNode> = serde_json::from_value(c["input"].clone()).unwrap();
        let local_ok = c["expect"]["localOk"].as_bool().unwrap();
        let local_res = validate_y_fragment(&nodes);
        if local_ok {
            let stats = local_res.unwrap_or_else(|e| panic!("y case '{name}' failed Local: {e:?}"));
            assert_eq!(stats, y_stats(&nodes), "y case '{name}' stats mismatch");

            if let Some(first) = nodes.first() {
                assert!(
                    validate_y_element(first, Some("doc"), 1).is_ok(),
                    "y case '{name}' first element failed validate_y_element"
                );
            }

            if let Some(want_blobs) = c["expect"].get("blobRefs") {
                let want_set: BTreeSet<String> =
                    serde_json::from_value(want_blobs.clone()).unwrap();
                assert_eq!(blob_refs_y(&nodes), want_set, "y case '{name}' blob_refs_y");
            }

            let (pm, repairs) =
                y_to_pm(&nodes).unwrap_or_else(|e| panic!("y case '{name}' y_to_pm failed: {e}"));
            validate_doc(&pm)
                .unwrap_or_else(|e| panic!("y case '{name}' y_to_pm output invalid: {e:?}"));
            let want_pm: PmNode = serde_json::from_value(c["expect"]["pm"].clone()).unwrap();
            let want_repairs: Repairs =
                serde_json::from_value(c["expect"]["repairs"].clone()).unwrap();
            assert_eq!(pm, want_pm, "y case '{name}' projected PM mismatch");
            assert_eq!(repairs, want_repairs, "y case '{name}' repairs mismatch");
        } else {
            let errs = local_res.expect_err(&format!("y case '{name}' unexpectedly passed Local"));
            let want = &c["expect"]["violation"];
            let want_path: Vec<usize> = serde_json::from_value(want["path"].clone()).unwrap();
            assert_eq!(errs.0[0].path, want_path, "y case '{name}' path mismatch");
            let got_json = serde_json::to_value(&errs.0[0].kind).unwrap();
            assert_eq!(
                got_json["type"], want["type"],
                "y case '{name}' kind mismatch"
            );
        }
    }
}

#[test]
fn y_tree_2x_local_slack_truncates_cleanly_in_y_to_pm() {
    // 1) Textblock 100 KiB of multi-byte UTF-8 ('é' = 2 bytes * 50,000 = 100,000 bytes):
    //    Passes Local (<= 131,072), truncates to <= 65,536 on UTF-8 char boundary in y_to_pm.
    let big_text_y = vec![YNode::Element {
        name: "paragraph".into(),
        attrs: BTreeMap::new(),
        children: vec![YNode::Text {
            runs: vec![YRun {
                text: "é".repeat(50_000),
                format: BTreeMap::new(),
            }],
        }],
    }];
    assert!(validate_y_fragment(&big_text_y).is_ok());
    let (pm, repairs) = y_to_pm(&big_text_y).unwrap();
    assert_eq!(repairs.truncated_text, 1);
    validate_doc(&pm).unwrap();
    assert!(plain_text(&pm, usize::MAX).len() <= 65_536);

    // 2) 70-column table (within 2x Local slack of 100, above Full 50):
    //    Passes Local, truncates to 50 columns in y_to_pm, and passes validate_doc.
    let cells: Vec<YNode> = (0..70)
        .map(|_| YNode::Element {
            name: "tableCell".into(),
            attrs: BTreeMap::from([("colspan".into(), YAny::BigInt(1))]),
            children: vec![YNode::Element {
                name: "paragraph".into(),
                attrs: BTreeMap::new(),
                children: vec![],
            }],
        })
        .collect();
    let wide_table_y = vec![YNode::Element {
        name: "table".into(),
        attrs: BTreeMap::new(),
        children: vec![YNode::Element {
            name: "tableRow".into(),
            attrs: BTreeMap::new(),
            children: cells,
        }],
    }];
    assert!(validate_y_fragment(&wide_table_y).is_ok());
    let (pm, repairs) = y_to_pm(&wide_table_y).unwrap();
    assert_eq!(repairs.truncated_table_cols, 20);
    validate_doc(&pm).unwrap();

    // 3) 105-column TableMap rowspan attack fails Local too (> 100).
    let mut attack_rows = Vec::new();
    for _ in 0..55 {
        let cell = YNode::Element {
            name: "tableCell".into(),
            attrs: BTreeMap::from([
                ("colspan".into(), YAny::BigInt(1)),
                ("rowspan".into(), YAny::BigInt(55)),
            ]),
            children: vec![YNode::Element {
                name: "paragraph".into(),
                attrs: BTreeMap::new(),
                children: vec![],
            }],
        };
        attack_rows.push(YNode::Element {
            name: "tableRow".into(),
            attrs: BTreeMap::new(),
            children: vec![cell.clone(), cell],
        });
    }
    let attack_y = vec![YNode::Element {
        name: "table".into(),
        attrs: BTreeMap::new(),
        children: attack_rows,
    }];
    let err = validate_y_fragment(&attack_y).unwrap_err();
    assert!(err.0.iter().any(|v| v.kind == ViolationKind::TableTooLarge));
}

#[test]
fn sanitize_pm_and_sanitize_fragment_clean_pasted_html_to_valid_docs() {
    let mut dirty = doc(vec![
        PmNode {
            kind: "orderedList".into(),
            attrs: BTreeMap::from([("start".into(), json!(0)), ("type".into(), json!("disc"))]),
            content: vec![PmNode {
                kind: "listItem".into(),
                attrs: BTreeMap::new(),
                content: vec![PmNode {
                    kind: "codeBlock".into(),
                    attrs: BTreeMap::from([("language".into(), json!("bad/lang name"))]),
                    content: vec![PmNode {
                        kind: "text".into(),
                        attrs: BTreeMap::new(),
                        content: vec![],
                        text: Some("let x = 1;".into()),
                        marks: vec![PmMark {
                            kind: "bold".into(),
                            attrs: BTreeMap::new(),
                        }],
                    }],
                    text: None,
                    marks: vec![],
                }],
                text: None,
                marks: vec![],
            }],
            text: None,
            marks: vec![],
        },
        PmNode {
            kind: "image".into(),
            attrs: BTreeMap::from([
                ("src".into(), json!("https://example.com/pic.png")),
                ("alt".into(), json!("External")),
                ("width".into(), json!("100%")),
            ]),
            content: vec![],
            text: None,
            marks: vec![],
        },
        PmNode {
            kind: "paragraph".into(),
            attrs: BTreeMap::new(),
            content: vec![PmNode {
                kind: "text".into(),
                attrs: BTreeMap::new(),
                content: vec![],
                text: Some("a".repeat(70_000)),
                marks: vec![
                    PmMark {
                        kind: "link".into(),
                        attrs: BTreeMap::from([("href".into(), json!("example.com"))]),
                    },
                    PmMark {
                        kind: "bold".into(),
                        attrs: BTreeMap::new(),
                    },
                    PmMark {
                        kind: "code".into(),
                        attrs: BTreeMap::new(),
                    },
                ],
            }],
            text: None,
            marks: vec![],
        },
    ]);

    let repairs = sanitize_pm(&mut dirty);
    assert!(repairs.repaired_attrs > 0);
    assert!(repairs.dropped_marks > 0);
    assert!(repairs.truncated_text >= 1);
    validate_doc(&dirty).expect("sanitize_pm must always produce a validate_doc-passing doc");

    let mut frag = vec![PmNode {
        kind: "paragraph".into(),
        attrs: BTreeMap::new(),
        content: vec![PmNode {
            kind: "text".into(),
            attrs: BTreeMap::new(),
            content: vec![],
            text: Some("ok".into()),
            marks: vec![PmMark {
                kind: "link".into(),
                attrs: BTreeMap::from([("href".into(), json!("javascript:alert(1)"))]),
            }],
        }],
        text: None,
        marks: vec![],
    }];
    let frag_repairs = sanitize_fragment("doc", 1, &mut frag);
    assert_eq!(frag_repairs.dropped_marks, 1);
    validate_fragment("doc", 1, &frag).expect("sanitized fragment must pass validate_fragment");
}

#[test]
fn extractors_match_fixture_and_utf8_truncation() {
    let fixture: Value = serde_json::from_str(EXTRACT_FIXTURE).unwrap();
    for c in fixture["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let d: PmNode = serde_json::from_value(c["input"].clone()).unwrap();
        validate_doc(&d).unwrap_or_else(|e| panic!("extract case '{name}' invalid doc: {e:?}"));

        let want_text = c["expect"]["plainText"].as_str().unwrap();
        assert_eq!(
            plain_text(&d, usize::MAX),
            want_text,
            "case '{name}' plain_text"
        );

        let want_checklist: Vec<ChecklistItem> =
            serde_json::from_value(c["expect"]["checklist"].clone()).unwrap();
        assert_eq!(checklist(&d), want_checklist, "case '{name}' checklist");

        let want_blobs: BTreeSet<String> =
            serde_json::from_value(c["expect"]["blobRefs"].clone()).unwrap();
        assert_eq!(blob_refs(&d), want_blobs, "case '{name}' blob_refs");

        let want_mentions: BTreeSet<String> =
            serde_json::from_value(c["expect"]["mentions"].clone()).unwrap();
        assert_eq!(mentions(&d), want_mentions, "case '{name}' mentions");
    }

    // UTF-8 char-boundary truncation and max_bytes == 0.
    let emoji_doc = doc(vec![p("🚀🎉🔥")]);
    assert_eq!(plain_text(&emoji_doc, 0), "");
    assert_eq!(plain_text(&emoji_doc, 5), "🚀");
    assert_eq!(plain_text(&emoji_doc, 8), "🚀🎉");
}
