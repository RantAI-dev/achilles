#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The Markdown export of a Doc against PostgreSQL: hostile content, what is too large to export,
//! and access that changes while the export runs. Written before the build; do not edit to make a
//! test pass. Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "doc_from_chat_pg/support.rs"]
mod support;

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::http::{HeaderMap, StatusCode, header};
use http_body_util::BodyExt;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde_json::Value;
use support::{Call, DOCS, Person, World, call, commit, exec, id_of};
use tower::ServiceExt;
use uuid::Uuid;
use yrs::types::Attrs;
use yrs::{
    Any, Doc, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlTextPrelim, XmlTextRef,
};

fn export(who: &Person, doc: Uuid) -> Call {
    call(who, "GET", format!("{DOCS}/{doc}/markdown"), None)
}

async fn fetch(app: Router, request: Call) -> (StatusCode, HeaderMap, String) {
    let res = app.oneshot(request.request()).await.unwrap();
    let (status, headers) = (res.status(), res.headers().clone());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    (status, headers, text)
}

fn code(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap_or_default();
    body["error"]["code"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

/// One transaction of the editor's document, stored as the sync server stores it.
async fn edit<T>(
    world: &World,
    asset: Uuid,
    doc: &Doc,
    change: impl FnOnce(&mut TransactionMut<'_>) -> T,
) -> T {
    let (made, update) = {
        let mut txn = doc.transact_mut();
        let made = change(&mut txn);
        (made, txn.encode_update_v1())
    };
    let store = world.boot.compaction_store();
    store
        .append_updates(world.org_id, asset, 1, &[&update])
        .await
        .unwrap();
    made
}

fn element(txn: &mut TransactionMut<'_>, parent: &impl XmlFragment, tag: &str) -> XmlElementRef {
    parent.push_back(txn, XmlElementPrelim::empty(tag))
}

fn block(
    txn: &mut TransactionMut<'_>,
    parent: &impl XmlFragment,
    tag: &str,
    text: &str,
) -> XmlTextRef {
    let node = element(txn, parent, tag);
    node.push_back(txn, XmlTextPrelim::new(text))
}

fn link(txn: &mut TransactionMut<'_>, body: &impl XmlFragment, text: &str, href: &str) {
    let run = block(txn, body, "paragraph", "");
    let href = HashMap::from([("href".to_owned(), Any::from(href))]);
    let mark = Attrs::from([(Arc::from("link"), Any::from(href))]);
    run.insert_with_attributes(txn, 0, text, mark);
}

/// HTML in text, alt, title, mention label, code and a table cell; script and data links; and the
/// characters that end a table cell or a code span.
fn hostile(txn: &mut TransactionMut<'_>, body: &impl XmlFragment, blob: Uuid) {
    block(
        txn,
        body,
        "paragraph",
        "<script>alert(1)</script> <img src=x onerror=1>",
    );
    link(txn, body, "bad script link", "javascript:alert(1)");
    link(
        txn,
        body,
        "bad data link",
        "data:text/html;base64,PHNjcmlwdD4=",
    );
    link(txn, body, "the plan", "https://example.com/plan");
    let line = element(txn, body, "paragraph");
    line.push_back(txn, XmlTextPrelim::new("Owner: "));
    let mention = element(txn, &line, "mention");
    mention.insert_attribute(txn, "id", Uuid::now_v7().to_string());
    mention.insert_attribute(txn, "label", "<b>Sari</b>");
    block(
        txn,
        body,
        "codeBlock",
        "<div>not html</div>\n```\n<span>still code</span>",
    );
    let image = element(txn, body, "image");
    image.insert_attribute(txn, "src", format!("/v1/blobs/{blob}"));
    image.insert_attribute(txn, "alt", "site <plan>\r\nsecond line");
    image.insert_attribute(txn, "title", "<i>hover</i>");
    let table = element(txn, body, "table");
    for (tag, cells) in [
        ("tableHeader", ["Item", "Note"]),
        (
            "tableCell",
            ["steel | concrete", "`a|b` <em>z</em>\rsecond"],
        ),
    ] {
        let row = element(txn, &table, "tableRow");
        for text in cells {
            let cell = element(txn, &row, tag);
            block(txn, &cell, "paragraph", text);
        }
    }
}

const EXPORTED: &str =
    "SELECT count(*) FROM audit_logs WHERE action = 'docs.exported' AND object_id = $1";

#[tokio::test]
async fn a_hostile_document_exports_without_html_scripts_or_image_urls() {
    let world = World::new().await;
    let asset = world.asset(&world.owner, "doc", "<b>Plan</b>").await;
    let blob = Uuid::now_v7();
    let doc = Doc::new();
    let body = doc.get_or_insert_xml_fragment("default");
    edit(&world, asset, &doc, |txn| hostile(txn, &body, blob)).await;

    let (status, headers, markdown) = fetch(world.app.clone(), export(&world.owner, asset)).await;
    assert_eq!(status, StatusCode::OK, "{markdown}");
    let disposition = headers[header::CONTENT_DISPOSITION].to_str().unwrap();
    assert!(disposition.contains("%3Cb%3EPlan"), "{disposition}");
    assert!(!disposition.contains('<'), "{disposition}");

    // The parser the codec imports with, so what it calls HTML a reader would run.
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let (mut text, mut links, mut cells) = (String::new(), Vec::new(), 0);
    for event in Parser::new_ext(&markdown, options) {
        match event {
            Event::Html(html) | Event::InlineHtml(html) => panic!("HTML {html:?}: {markdown}"),
            Event::Start(Tag::Image { .. }) => panic!("an image: {markdown}"),
            Event::Start(Tag::Link { dest_url, .. }) => links.push(dest_url.to_string()),
            Event::Start(Tag::TableCell) => cells += 1,
            Event::Text(part) | Event::Code(part) => text.push_str(&part),
            Event::SoftBreak | Event::HardBreak | Event::End(TagEnd::Paragraph) => text.push('\n'),
            _ => {}
        }
    }
    assert_eq!(links, ["https://example.com/plan"], "{markdown}");
    assert_eq!(cells, 4, "{markdown}");
    for kept in [
        "<script>alert(1)</script>",
        "bad script link",
        "bad data link",
        "<b>Sari</b>",
        "<div>not html</div>",
        "<span>still code</span>",
        "steel | concrete",
        "<em>z</em>",
    ] {
        assert!(text.contains(kept), "{kept}: {markdown}");
    }
    let alt = markdown.split('\n').find(|line| line.contains("site "));
    assert!(alt.is_some_and(|line| line.contains("second line") && !line.contains('\r')));
    assert!(!markdown.contains("/v1/blobs") && !markdown.contains(&blob.to_string()));
    assert_eq!(world.count(EXPORTED, asset).await, 1);
    world.finish().await;
}

#[tokio::test]
async fn an_export_with_every_merge_slot_held_asks_to_retry() {
    let world = World::new().await;
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let permits = world.boot.state.merge_permits();
    let mut held = Vec::new();
    while let Ok(permit) = Arc::clone(&permits).try_acquire_owned() {
        held.push(permit);
    }

    let (status, headers, body) = fetch(world.app.clone(), export(&world.owner, asset)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(code(&body), "unavailable");
    assert!(headers.contains_key(header::RETRY_AFTER));

    drop(held);
    let (status, _, body) = fetch(world.app.clone(), export(&world.owner, asset)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    world.finish().await;
}

/// `blocks` code blocks of 32,000 lines each under 13 nested lists, so every line is written
/// behind 26 spaces.
async fn nested_code(world: &World, asset: Uuid, doc: &Doc, blocks: usize) {
    let body = doc.get_or_insert_xml_fragment("default");
    let item = edit(world, asset, doc, |txn| {
        let mut list = element(txn, &body, "bulletList");
        for _ in 1..13 {
            let item = element(txn, &list, "listItem");
            block(txn, &item, "paragraph", "Step");
            list = element(txn, &item, "bulletList");
        }
        let item = element(txn, &list, "listItem");
        block(txn, &item, "paragraph", "Log");
        item
    })
    .await;
    let lines = "x\n".repeat(32_000);
    for _ in 0..blocks {
        edit(world, asset, doc, |txn| {
            block(txn, &item, "codeBlock", &lines);
        })
        .await;
    }
}

#[tokio::test]
async fn a_document_that_would_be_cut_or_grow_past_32_mib_is_refused() {
    #[derive(Debug)]
    enum Size {
        LongParagraph,
        ManyBlocks,
        /// 2.7 MB of code that renders to more than 32 MiB.
        DeepCode,
        /// The same nesting with one block, which fits.
        DeepCodeThatFits,
    }
    let world = World::new().await;
    for size in [
        Size::LongParagraph,
        Size::ManyBlocks,
        Size::DeepCode,
        Size::DeepCodeThatFits,
    ] {
        let asset = world.asset(&world.owner, "doc", "Site report").await;
        let doc = Doc::new();
        let body = doc.get_or_insert_xml_fragment("default");
        match size {
            Size::LongParagraph => {
                edit(&world, asset, &doc, |txn| {
                    block(txn, &body, "paragraph", &"a".repeat(70_000));
                })
                .await;
            }
            Size::ManyBlocks => {
                edit(&world, asset, &doc, |txn| {
                    for _ in 0..20_001 {
                        block(txn, &body, "paragraph", "a");
                    }
                })
                .await;
            }
            Size::DeepCode => nested_code(&world, asset, &doc, 42).await,
            Size::DeepCodeThatFits => nested_code(&world, asset, &doc, 1).await,
        }

        let (status, _, body) = fetch(world.app.clone(), export(&world.owner, asset)).await;
        if matches!(size, Size::DeepCodeThatFits) {
            assert_eq!(status, StatusCode::OK, "{size:?}");
        } else {
            assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{size:?}");
            assert_eq!(code(&body), "payload_too_large", "{size:?}");
        }
    }
    world.finish().await;
}

#[tokio::test]
async fn access_that_changes_while_the_export_runs_is_judged_again_before_the_file_leaves() {
    #[derive(Debug, Clone, Copy)]
    enum Change {
        Nothing,
        Unshared,
        Trashed,
        BecameGuest,
        Deactivated,
    }
    let cases = [
        (Change::Nothing, StatusCode::OK, ""),
        (Change::Unshared, StatusCode::NOT_FOUND, "not_found"),
        (Change::Trashed, StatusCode::NOT_FOUND, "not_found"),
        (Change::BecameGuest, StatusCode::NOT_FOUND, "not_found"),
        (
            Change::Deactivated,
            StatusCode::FORBIDDEN,
            "permission_denied",
        ),
    ];
    for (change, expected, refusal) in cases {
        let world = World::new().await;
        let reader = world.member("sari").await;
        let chat = world.channel(&world.owner, "Site crew", &[&reader]).await;
        let asset = world.doc_from(&world.owner, chat, "Site report").await;
        let doc = Doc::new();
        let body = doc.get_or_insert_xml_fragment("default");
        edit(&world, asset, &doc, |txn| {
            block(txn, &body, "paragraph", "Pour the slab on Monday");
        })
        .await;

        // The export stops while it loads the content, after its first look at the reader.
        let (mut holder, pid) = world.holder().await;
        exec(
            &mut holder,
            "LOCK TABLE crdt_updates IN ACCESS EXCLUSIVE MODE",
            &[],
        )
        .await;
        let exported = tokio::spawn(fetch(world.app.clone(), export(&reader, asset)));
        world.blocked_by(pid, &exported).await;
        let changed = match change {
            Change::Nothing => None,
            Change::Unshared => {
                let uri = format!("/v1/workspace/assets/{asset}/grants");
                let list = call(&world.owner, "GET", uri.clone(), None);
                let grant = id_of(&world.ok(list, StatusCode::OK).await["data"][0]["id"]);
                let remove = call(&world.owner, "DELETE", format!("{uri}/{grant}"), None);
                world.ok(remove, StatusCode::NO_CONTENT).await;
                None
            }
            Change::Trashed => Some((
                "UPDATE workspace_assets SET trashed_at = now(), \
                 purge_at = now() + interval '30 days' WHERE id = $1",
                asset,
            )),
            Change::BecameGuest => Some((
                "UPDATE org_members SET role = 'guest' WHERE user_id = $1",
                reader.id,
            )),
            Change::Deactivated => Some((
                "UPDATE org_members SET deactivated_at = now() WHERE user_id = $1",
                reader.id,
            )),
        };
        if let Some((sql, id)) = changed {
            assert_eq!(world.exec(sql, &[id]).await, 1);
        }
        commit(holder).await;

        let (status, _, body) = exported.await.unwrap();
        assert_eq!(status, expected, "{change:?}: {body}");
        if status == StatusCode::OK {
            assert!(body.contains("Pour the slab"), "{body}");
            assert_eq!(world.count(EXPORTED, asset).await, 1);
        } else {
            assert_eq!(code(&body), refusal, "{change:?}");
            assert_eq!(world.count(EXPORTED, asset).await, 0, "{change:?}");
        }
        world.finish().await;
    }
}
