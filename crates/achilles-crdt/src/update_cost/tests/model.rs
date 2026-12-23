//! The walk charges against a plain list that places, splits and joins items the way yrs 0.28.2
//! does, over random concurrent edits and over right origins no client would write.

use std::collections::{BTreeMap, HashSet, VecDeque};

use yrs::{Any, Array, ArrayRef, Out};

use super::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use super::*;
use crate::wire::WireBlock;

const SERVER: u64 = 500;
const WRITERS: [u64; 4] = [3, 400, 600, 9_000];
/// Writers of origins picked at random, one below and one above all others.
const HOSTILE: [u64; 2] = [1, 20_000];

type Id = (u64, u32);

struct Random(u64);

impl Random {
    fn below(&mut self, most: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        u32::try_from(self.0 % u64::from(most.max(1))).unwrap()
    }
}

struct Piece {
    client: u64,
    clock: u32,
    len: u32,
    origin: Option<Id>,
    right: Option<Id>,
}

impl Piece {
    fn id(&self) -> Id {
        (self.client, self.clock)
    }
}

#[derive(Default)]
struct Model(Vec<Piece>);

impl Model {
    fn at(&self, id: Id) -> Option<usize> {
        self.0.iter().position(|piece| {
            piece.client == id.0 && piece.clock <= id.1 && id.1 < piece.clock + piece.len
        })
    }

    fn end(&self, client: u64) -> u32 {
        let held = self.0.iter().filter(|piece| piece.client == client);
        held.map(|piece| piece.clock + piece.len).max().unwrap_or(0)
    }

    /// Makes `id` the first clock of a piece.
    fn split(&mut self, id: Id) {
        let Some(at) = self.at(id) else {
            return;
        };
        let piece = &mut self.0[at];
        if piece.clock == id.1 {
            return;
        }
        let rest = Piece {
            client: id.0,
            clock: id.1,
            len: piece.clock + piece.len - id.1,
            origin: Some((id.0, id.1 - 1)),
            right: piece.right,
        };
        piece.len = id.1 - piece.clock;
        self.0.insert(at + 1, rest);
    }

    /// Joins what yrs joins once an update is in: a piece written right after its neighbour.
    fn join(&mut self) {
        let mut at = 0;
        while at + 1 < self.0.len() {
            let (left, right) = (&self.0[at], &self.0[at + 1]);
            let follows = left.client == right.client
                && left.clock + left.len == right.clock
                && right.origin == Some((left.client, right.clock - 1))
                && left.right == right.right;
            if follows {
                self.0[at].len += right.len;
                self.0.remove(at + 1);
            } else {
                at += 1;
            }
        }
    }

    /// Places one item and gives the items looked at.
    fn integrate(&mut self, item: Piece) -> u64 {
        // As in yrs, the left neighbour is the piece that ended at the origin before the right
        // origin was split off: a right origin in the same piece leaves only its first part.
        let ends_at_origin = item.origin.map(|(client, clock)| {
            self.split((client, clock + 1));
            self.0[self.at((client, clock)).unwrap()].id()
        });
        if let Some(right) = item.right {
            self.split(right);
        }
        let left = ends_at_origin.map(|id| self.at(id).unwrap());
        let right = item.right.map(|id| self.at(id).unwrap());
        let mut place = left.map_or(0, |left| left + 1);
        let conflict = match (left, right) {
            (None, None) => true,
            (None, Some(right)) => right > 0,
            (Some(left), _) => right != (left + 1 < self.0.len()).then_some(left + 1),
        };
        let mut steps = 0;
        let mut before = HashSet::new();
        let mut conflicting = HashSet::new();
        let from = if conflict { place } else { self.0.len() };
        for at in from..self.0.len() {
            if Some(at) == right {
                break;
            }
            let other = &self.0[at];
            steps += 1;
            before.insert(other.id());
            conflicting.insert(other.id());
            if item.origin == other.origin {
                if other.client < item.client {
                    place = at + 1;
                    conflicting.clear();
                } else if item.right == other.right {
                    break;
                }
                continue;
            }
            let Some(above) = other.origin.and_then(|id| self.at(id)) else {
                break;
            };
            let above = self.0[above].id();
            if !before.contains(&above) {
                break;
            }
            if !conflicting.contains(&above) {
                place = at + 1;
                conflicting.clear();
            }
        }
        self.0.insert(place, item);
        steps
    }

    /// Each clock in document order, as the value written there.
    fn values(&self) -> Vec<i64> {
        let pieces = self.0.iter();
        pieces
            .flat_map(|piece| (0..piece.len).map(|at| value(piece.client, piece.clock + at)))
            .collect()
    }
}

fn value(client: u64, clock: u32) -> i64 {
    i64::try_from(client).unwrap() * 1_000_000 + i64::from(clock)
}

fn values_of(doc: &Doc) -> Vec<i64> {
    let list = doc.get_or_insert_array("p");
    let txn = doc.transact();
    let values = list.iter(&txn).map(|out| match out {
        Out::Any(any) => any.cast::<i64>().unwrap(),
        other => panic!("not a value: {other:?}"),
    });
    values.collect()
}

struct Writer {
    client: u64,
    doc: Doc,
    sent: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Writer {
    fn new(server: &Doc, client: u64) -> Self {
        let doc = copy(server, client);
        let sent = sent(&doc);
        Self { client, doc, sent }
    }

    fn insert(&self, list: &ArrayRef, at: u32, count: u32) {
        let mut txn = self.doc.transact_mut();
        let next = txn.state_vector().get(&ClientID::new(self.client));
        let values: Vec<Any> = (0..count)
            .map(|offset| Any::from(value(self.client, next + offset)))
            .collect();
        list.insert_range(&mut txn, at, values);
    }

    /// A few inserts, often at one place again and again, which names one left origin many times.
    fn edit(&self, random: &mut Random) {
        let list = self.doc.get_or_insert_array("p");
        let len = list.len(&self.doc.transact());
        let at = match random.below(4) {
            0 => 0,
            1 => len,
            _ => random.below(len.min(4) + 1),
        };
        let backwards = random.below(2) == 0;
        for number in 0..=random.below(5) {
            let count = 1 + random.below(3);
            let len = list.len(&self.doc.transact());
            let at = if backwards { at } else { at + number };
            self.insert(&list, at.min(len), count);
        }
    }

    /// What the writer has not sent yet, as one update.
    fn queued(&self) -> Option<Vec<u8>> {
        let updates: Vec<Vec<u8>> = self.sent.lock().unwrap().drain(..).collect();
        (!updates.is_empty()).then(|| yrs::merge_updates_v1(updates).unwrap())
    }

    fn receive(&self, server: &Doc) {
        let held = self.doc.transact().state_vector();
        let missing = server.transact().encode_state_as_update_v1(&held);
        apply(&self.doc, &missing);
        self.sent.lock().unwrap().clear();
    }
}

/// Blocks of a writer whose origins are any clocks the document holds.
fn hostile(model: &Model, client: u64, random: &mut Random) -> Vec<u8> {
    let start = model.end(client);
    let mut held: Vec<Id> = Vec::new();
    for piece in &model.0 {
        held.extend((0..piece.len).map(|at| (piece.client, piece.clock + at)));
    }
    // A few places over and over, so that origins are shared.
    let near = 1 + random.below(held.len() as u32);
    // Half of the updates write every block before the same clock, or before none.
    let shared = (random.below(2) == 0).then(|| {
        let at = random.below(held.len() as u32) as usize;
        (random.below(2) == 0)
            .then(|| held.get(at).copied())
            .flatten()
    });
    let mut blocks = Vec::new();
    let mut clock = start;
    for _ in 0..=random.below(5) {
        let count = 1 + random.below(3);
        let pick = |random: &mut Random| {
            let at = near.saturating_sub(random.below(3) + 1) as usize;
            held.get(at).copied()
        };
        let origin = (random.below(5) > 0).then(|| pick(random)).flatten();
        let right = match shared {
            Some(right) => right,
            None => (random.below(3) > 0).then(|| pick(random)).flatten(),
        };
        let values = (0..count)
            .map(|at| AnySpec::BigInt(value(client, clock + at)))
            .collect();
        let content = ContentSpec::Any(values);
        let mut spec = match origin {
            Some(origin) => BlockSpec::inherited(origin, content),
            None => BlockSpec::root(content, "p"),
        };
        spec.right_origin = right;
        blocks.push(RawBlock::item(spec));
        held.extend((0..count).map(|at| (client, clock + at)));
        clock += count;
    }
    UpdateSpec::one_client(client, start, blocks).encode()
}

/// The blocks in the order yrs integrates them: the client with the highest id first, and before a
/// block whatever it is written beside.
fn in_yrs_order<'a>(wire: &'a WireUpdate, model: &Model) -> Vec<&'a WireBlock> {
    let mut queues: BTreeMap<u64, VecDeque<&WireBlock>> = BTreeMap::new();
    for block in wire.iter_blocks() {
        queues.entry(block.id.client).or_default().push_back(block);
    }
    let mut ends: BTreeMap<u64, u32> = BTreeMap::new();
    for piece in &model.0 {
        let end = ends.entry(piece.client).or_default();
        *end = (*end).max(piece.clock + piece.len);
    }
    let mut order = Vec::new();
    while let Some((&client, _)) = queues.iter().rfind(|(_, queue)| !queue.is_empty()) {
        next_of(client, &mut queues, &mut ends, &mut order);
    }
    order
}

fn next_of<'a>(
    client: u64,
    queues: &mut BTreeMap<u64, VecDeque<&'a WireBlock>>,
    ends: &mut BTreeMap<u64, u32>,
    order: &mut Vec<&'a WireBlock>,
) {
    let block = queues.get_mut(&client).unwrap().pop_front().unwrap();
    let item = block.item().unwrap();
    for beside in [item.origin, item.right_origin].into_iter().flatten() {
        while beside.client != client
            && ends.get(&beside.client).copied().unwrap_or_default() <= beside.clock
        {
            next_of(beside.client, queues, ends, order);
        }
    }
    ends.insert(client, block.end_clock());
    order.push(block);
}

/// Sends `update` to the room and the model, and holds each walk against its charge.
fn send(room: &mut Room, model: &mut Model, update: &[u8]) -> u64 {
    let charged: std::collections::HashMap<Wid, u64> = room
        .check(update, u64::MAX / 32)
        .unwrap()
        .walks
        .into_iter()
        .collect();
    let wire = WireUpdate::decode(update).unwrap();
    let mut furthest = 0;
    for block in in_yrs_order(&wire, model) {
        let end = model.end(block.id.client);
        if block.end_clock() <= end {
            continue;
        }
        let item = block.item().unwrap();
        let clock = block.id.clock.max(end);
        let origin = if clock > block.id.clock {
            Some((block.id.client, clock - 1))
        } else {
            item.origin.map(|id| (id.client, id.clock))
        };
        let piece = Piece {
            client: block.id.client,
            clock,
            len: block.end_clock() - clock,
            origin,
            right: item.right_origin.map(|id| (id.client, id.clock)),
        };
        let steps = model.integrate(piece);
        let held = charged[&Wid::new(block.id.client, clock)];
        assert!(
            steps <= held,
            "{:?} looked at {steps}, charged {held}",
            (block.id.client, clock)
        );
        furthest = furthest.max(steps);
    }
    room.take(update);
    model.join();
    assert_eq!(values_of(&room.doc), model.values());
    furthest
}

#[test]
fn no_walk_of_a_list_looks_at_more_items_than_are_charged() {
    let mut furthest = 0;
    for seed in 1..=60_u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let server = document(SERVER);
        server.get_or_insert_array("p");
        let writers: Vec<Writer> = WRITERS
            .iter()
            .map(|&client| Writer::new(&server, client))
            .collect();
        let mut room = Room::load(server);
        let mut model = Model::default();
        for _ in 0..60 {
            if random.below(8) == 0 && !model.0.is_empty() {
                let client = HOSTILE[random.below(2) as usize];
                let update = hostile(&model, client, &mut random);
                furthest = furthest.max(send(&mut room, &mut model, &update));
                continue;
            }
            let writer = &writers[random.below(WRITERS.len() as u32) as usize];
            writer.edit(&mut random);
            // Most edits wait, so writers work apart for a while.
            if random.below(3) == 0 {
                if let Some(update) = writer.queued() {
                    furthest = furthest.max(send(&mut room, &mut model, &update));
                }
                writer.receive(&room.doc);
            }
        }
        for writer in &writers {
            if let Some(update) = writer.queued() {
                furthest = furthest.max(send(&mut room, &mut model, &update));
            }
        }
    }
    // The edits do make yrs walk.
    assert!(furthest > 10, "{furthest}");
}

/// As above, where one update brings the edits of several writers, so that the order in which yrs
/// takes in the clients matters.
#[test]
fn no_walk_of_an_update_of_several_clients_looks_at_more_items_than_are_charged() {
    let (mut furthest, mut several) = (0, 0);
    for seed in 1..=60_u64 {
        let mut random = Random(seed.wrapping_mul(0xD134_2543_DE82_EF95));
        let server = document(SERVER);
        server.get_or_insert_array("p");
        let writers: Vec<Writer> = WRITERS
            .iter()
            .map(|&client| Writer::new(&server, client))
            .collect();
        let mut room = Room::load(server);
        let mut model = Model::default();
        for _ in 0..30 {
            for writer in &writers {
                writer.edit(&mut random);
            }
            if random.below(3) > 0 {
                continue;
            }
            let sending: Vec<&Writer> = writers.iter().filter(|_| random.below(3) > 0).collect();
            let mut updates: Vec<Vec<u8>> = sending.iter().filter_map(|w| w.queued()).collect();
            if random.below(3) == 0 && !model.0.is_empty() {
                updates.extend(HOSTILE.map(|client| hostile(&model, client, &mut random)));
            }
            if updates.is_empty() {
                continue;
            }
            let update = yrs::merge_updates_v1(updates).unwrap();
            let clients = &WireUpdate::decode(&update).unwrap().clients;
            several += u32::from(clients.len() > 1);
            furthest = furthest.max(send(&mut room, &mut model, &update));
            for writer in sending {
                writer.receive(&room.doc);
            }
        }
    }
    assert!(furthest > 10 && several > 100, "{furthest} {several}");
}
