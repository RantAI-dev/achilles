#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Long random sessions of two honest clients on one document: no update is refused, and the room
//! and both clients end with the same content. A failure names its seed and step.

#[allow(dead_code, reason = "each test file uses a part of the support")]
mod cost_support;

use std::collections::VecDeque;

use cost_support::*;
use yrs::types::Attrs;
use yrs::types::text::YChange;
use yrs::undo::UndoManager;
use yrs::{Any, Out, ReadTxn, Text, Transact, TransactionMut, XmlFragment, XmlFragmentRef};

const STEPS: u32 = 2_000;

/// One client, its undo manager and what waits on each side of its connection.
struct Client {
    writer: Writer,
    undo: UndoManager<()>,
    offline: bool,
    /// Own updates the room has not seen.
    outbox: VecDeque<Vec<u8>>,
    /// Updates of the other client, as the room passed them on.
    inbox: VecDeque<Vec<u8>>,
    sent: Vec<Vec<u8>>,
}

impl Client {
    fn new(id: u64, stored: &[u8]) -> Self {
        let writer = Writer::joined(id, stored);
        let undo = undo_manager(&writer);
        Self {
            writer,
            undo,
            offline: false,
            outbox: VecDeque::new(),
            inbox: VecDeque::new(),
            sent: Vec::new(),
        }
    }

    fn keep(&mut self) {
        self.outbox.extend(self.writer.unsent());
    }

    fn catch_up(&mut self) {
        while let Some(update) = self.inbox.pop_front() {
            receive(&self.writer.doc, &update);
        }
    }
}

/// The runs of the paragraph at `at` from character `from`, each with its marks.
fn runs(root: &XmlFragmentRef, txn: &impl ReadTxn, at: u32, from: u32) -> Vec<(String, Attrs)> {
    let mut seen = 0;
    let mut out = Vec::new();
    for run in text_of(root, txn, at).diff(txn, YChange::identity) {
        let Out::Any(Any::String(chunk)) = run.insert else {
            continue;
        };
        let len = u32::try_from(chunk.len()).unwrap();
        if seen + len > from {
            let tail = &chunk[from.saturating_sub(seen) as usize..];
            let attrs = run.attributes.map(|attrs| *attrs).unwrap_or_default();
            out.push((tail.to_owned(), attrs));
        }
        seen += len;
    }
    out
}

/// Writes runs at the end of the text of the paragraph at `at`, with exactly their marks.
fn append(root: &XmlFragmentRef, txn: &mut TransactionMut, at: u32, added: Vec<(String, Attrs)>) {
    let text = text_of(root, txn, at);
    for (chunk, attrs) in added {
        let end = text.len(txn);
        text.insert_with_attributes(txn, end, &chunk, attrs);
    }
}

fn any_mark(rng: &mut Rng) -> Attrs {
    let on = rng.below(3) != 0;
    match rng.below(5) {
        0 => mark("bold", on),
        1 => mark("italic", on),
        2 => mark("strike", on),
        3 => mark("underline", on),
        _ => {
            let value = if on {
                let href = ("href".to_owned(), Any::from("https://example.com"));
                Any::from(std::collections::HashMap::from([href]))
            } else {
                Any::Null
            };
            Attrs::from([("link".into(), value)])
        }
    }
}

/// One user action other than undo, as one transaction.
fn act(client: &mut Client, rng: &mut Rng) {
    let count = blocks(&client.writer.doc);
    if count < 2 {
        client.writer.paragraphs(0, 20, &["a new start"]);
        client.writer.unsent().into_iter().for_each(|update| {
            client.outbox.push_back(update);
        });
        return;
    }
    let at = rng.below(count);
    let kind = rng.below(10);
    let (first, second) = (rng.below(1 << 16), rng.below(1 << 16));
    let attrs = any_mark(rng);
    let root = client.writer.root.clone();
    {
        let mut txn = client.writer.doc.transact_mut();
        let txn = &mut txn;
        let len = text_of(&root, txn, at).len(txn);
        match kind {
            // Typing.
            0..=2 => {
                let text = text_of(&root, txn, at);
                text.insert(txn, first % (len + 1), "typed ");
            }
            // Paste, now and then a long one.
            3 => {
                let many = if first % 8 == 0 { 200 } else { 1 + first % 20 };
                for index in at..at + many {
                    paragraph(&root, txn, index, &["pasted words"]);
                }
            }
            // Delete characters, or whole paragraphs.
            4 if len > 0 => {
                let from = first % len;
                let text = text_of(&root, txn, at);
                text.remove_range(txn, from, 1 + second % (len - from));
            }
            4 | 5 => {
                let many = if first % 8 == 0 { 100 } else { 1 + first % 4 };
                root.remove_range(txn, at, many.min(count - at));
            }
            // Marks.
            6 | 7 if len > 0 => {
                let from = first % len;
                let text = text_of(&root, txn, at);
                text.format(txn, from, 1 + second % (len - from), attrs);
            }
            // Split a paragraph.
            8 => {
                let from = first % (len + 1);
                let tail = runs(&root, txn, at, from);
                paragraph(&root, txn, at + 1, &[""]);
                append(&root, txn, at + 1, tail);
                let text = text_of(&root, txn, at);
                text.remove_range(txn, from, len - from);
            }
            // Join a paragraph with the next one.
            9 if at + 1 < count => {
                let next = runs(&root, txn, at + 1, 0);
                append(&root, txn, at, next);
                root.remove(txn, at + 1);
            }
            _ => {
                let text = text_of(&root, txn, at);
                text.insert(txn, len, ".");
            }
        }
    }
    client.keep();
}

/// Several undo steps in a row, then perhaps some redo steps, each sent as it is made.
fn undo_and_redo(client: &mut Client, rng: &mut Rng) {
    let back = 1 + rng.below(6);
    let mut undone = 0;
    while undone < back && client.undo.undo_blocking() {
        undone += 1;
        client.keep();
    }
    let forward = rng.below(undone + 1);
    for _ in 0..forward {
        if !client.undo.redo_blocking() {
            break;
        }
        client.keep();
    }
}

/// The queue goes to the room one update at a time, in order.
fn send(room: &mut Room, from: &mut Client, to: &mut Client, what: &str) {
    while let Some(update) = from.outbox.pop_front() {
        room.accept(&update, what);
        to.inbox.push_back(update.clone());
        from.sent.push(update);
    }
}

fn session(seed: u64) {
    let author = Writer::joined(1, &[]);
    author.paragraphs(0, 10_000, &["the document starts with a line of text"]);
    let stored = state_of(&author.doc);
    let mut room = Room::over(handler(), &stored);
    let mut clients = [Client::new(2, &stored), Client::new(3, &stored)];
    let mut rng = Rng::new(seed);

    for step in 0..STEPS {
        let what = format!("seed {seed}, step {step}");
        let who = rng.below(2) as usize;
        let [left, right] = &mut clients;
        let (client, other) = if who == 0 {
            (left, right)
        } else {
            (right, left)
        };
        match rng.below(20) {
            0 => client.offline = !client.offline,
            1 | 2 => undo_and_redo(client, &mut rng),
            // An acknowledgement was lost, so an update is sent again.
            3 if !client.offline && !client.sent.is_empty() => {
                let again = rng.below(u32::try_from(client.sent.len()).unwrap()) as usize;
                room.accept(&client.sent[again], &format!("{what}, sent again"));
            }
            _ => act(client, &mut rng),
        }
        if !client.offline {
            // Own updates first; what the other wrote meanwhile is applied after them.
            send(&mut room, client, other, &what);
            if rng.below(3) != 0 {
                client.catch_up();
            }
        }
    }

    let what = format!("seed {seed}, at the end");
    let [left, right] = &mut clients;
    send(&mut room, left, right, &what);
    send(&mut room, right, left, &what);
    left.catch_up();
    right.catch_up();
    let server = content(&room.doc);
    assert_eq!(content(&left.writer.doc), server, "seed {seed}: the first");
    assert_eq!(
        content(&right.writer.doc),
        server,
        "seed {seed}: the second"
    );
}

#[tokio::test]
async fn honest_session_seed_1() {
    session(1);
}

#[tokio::test]
async fn honest_session_seed_2() {
    session(2);
}

#[tokio::test]
async fn honest_session_seed_3() {
    session(3);
}

#[tokio::test]
async fn honest_session_seed_4() {
    session(4);
}

#[tokio::test]
async fn honest_session_seed_5() {
    session(5);
}
