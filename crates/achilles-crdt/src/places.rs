//! Where each item sits (W4-3), generic over asset kinds. A place is read
//! from every neighbour an item names; if the neighbours disagree the update is refused,
//! because yrs and Yjs would seat the item differently. Stored places never go stale on
//! their own: with garbage collection on, the children of a deleted type become GC blocks,
//! so a stored `Child` place is live exactly when its parent branch is not deleted in the
//! document right now. That is read live on every check, never maintained after deletes.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use yrs::branch::BranchID;
use yrs::{Doc, ReadTxn, Transact};

use crate::handler::HandlerViolation;
use crate::wire::{Wid, WireBlock, WireBlockKind, WireContent, WireItem, WireParent, WireUpdate};

mod intern;

use intern::InternTable;
#[cfg(any(test, feature = "test-support"))]
pub use intern::{intern_comparisons, reset_intern_comparisons};

/// The total depth above which a newly created type is refused, stored ancestors
/// included: yrs deletes and collects nested types recursively, so a chain stacked
/// sixty-four levels per update would overflow its stack on one delete even though
/// each update stayed shallow on its own.
pub const MAX_NEW_TYPE_DEPTH: u32 = 64;

/// The longest `parent_sub` key an update may name: yrs hashes the parent map for every later item, so one huge key makes a whole update quadratic.
pub const MAX_PARENT_SUB_KEY_BYTES: usize = 1_024;

/// The longest root name an update may name: a stored root's `Arc` and the one interned
/// per resolve are different allocations, so comparing two claims compares the name
/// bytes once per item that names both. One huge stored root makes a whole update
/// quadratic in its name length. Honest root names are short: Docs writes `default`.
pub const MAX_ROOT_NAME_BYTES: usize = 1_024;

/// Where an item sits: what the neighbours claim, stored or in the update. A child of a
/// branch that is not live sits in collected ground instead, so one type serves before
/// and after liveness is read. The attribute key belongs to the place: `title` and `src`
/// of one image are different places, because yrs takes an item's key from its left
/// neighbour while Yjs keeps the explicit one. A root branch is a map too, so a root
/// place carries its key the same way: yrs seats an inherited item under its left
/// neighbour's key in the root map, and a place without the key would seat it under the
/// root itself. Names and keys are shared `Arc`s, interned
/// once per update, so equal names compare by pointer instead of copying up to 1,024
/// bytes per name.
#[derive(Debug, Clone, Eq)]
pub enum NominalPlace {
    Root {
        name: Arc<str>,
        key: Option<Arc<str>>,
    },
    Child {
        parent: Wid,
        key: Option<Arc<str>>,
    },
    Collected,
}

/// The place after liveness is read: the same type, because liveness only ever turns a
/// child of a dead branch into `Collected`; it never changes which key a place names.
pub type ExactPlace = NominalPlace;

impl NominalPlace {
    fn root(name: Arc<str>, key: Option<Arc<str>>) -> Self {
        Self::Root { name, key }
    }

    fn child(parent: Wid, key: Option<Arc<str>>) -> Self {
        Self::Child { parent, key }
    }
}

fn arc_eq(left: &Arc<str>, right: &Arc<str>) -> bool {
    Arc::ptr_eq(left, right) || (left.len() == right.len() && left.as_ref() == right.as_ref())
}

fn arc_opt_eq(left: &Option<Arc<str>>, right: &Option<Arc<str>>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => arc_eq(left, right),
        _ => false,
    }
}

/// Compares two claims, not a table lookup, so this equality is outside the
/// intern comparison counter: the counter covers only name comparisons
/// inside the intern tables (see `intern`).
impl PartialEq for NominalPlace {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Root {
                    name: left_name,
                    key: left_key,
                },
                Self::Root {
                    name: right_name,
                    key: right_key,
                },
            ) => arc_eq(left_name, right_name) && arc_opt_eq(left_key, right_key),
            (
                Self::Child {
                    parent: left_parent,
                    key: left_key,
                },
                Self::Child {
                    parent: right_parent,
                    key: right_key,
                },
            ) => left_parent == right_parent && arc_opt_eq(left_key, right_key),
            (Self::Collected, Self::Collected) => true,
            _ => false,
        }
    }
}

/// The place one resolved wire block sits in, and the depth of the type it creates.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedBlock {
    pub nominal: NominalPlace,
    pub exact: ExactPlace,
    /// Depth of this block's type when it creates one, counted from the root: a stored
    /// parent contributes the depth the index stored for it, so the total is the depth
    /// yrs recurses over. Meaningless for blocks that create no type.
    pub depth: u32,
}

/// One clock range and the place it was staged with, committed only after a good apply.
#[derive(Debug, Clone, PartialEq)]
pub struct StagedRange {
    pub client: u64,
    pub start: u32,
    pub end: u32,
    pub nominal: NominalPlace,
    /// The resolved total depth of the block's place, stored with the run so a later
    /// update counts its stored ancestors instead of restarting at zero.
    pub depth: u32,
}

/// The ranges a successful check staged. Dropped uncommitted at the next check when the
/// apply or the validation after it never committed them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StagedPlaces {
    pub ranges: Vec<StagedRange>,
}

/// The place stored for one run of clocks. Equal adjacent runs merge, so a run stays small:
/// a root or a key is a small integer into `roots` or `keys`, not a string.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StoredPlace {
    Root { name: u32, key: Option<u32> },
    Child { parent: Wid, key: Option<u32> },
    Collected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PlaceRun {
    start: u32,
    end: u32,
    place: StoredPlace,
    depth: u32,
}

/// Per client, a run-length map from clock ranges to places. Whether a stored parent
/// branch is live is read from the document at check time, never stored.
#[derive(Debug, Clone, Default)]
pub struct PlaceIndex {
    roots: InternTable,
    keys: InternTable,
    runs: BTreeMap<u64, Vec<PlaceRun>>,
}

impl PlaceIndex {
    pub fn empty() -> Self {
        Self::default()
    }

    /// The stored place of one clock, before liveness is read. `None` when the clock is
    /// unseen, when a stored root-name index does not resolve (see `roots.shared_at` in the
    /// `Root` arm), or when a stored key index does not resolve (in either the `Root` or the
    /// `Child` arm, via `stored_key`). Callers that require a place refuse on `None`
    /// (`exact_place_of_id` and the resent-tail check in `compute_block`), so a corrupt
    /// root name or key cannot seat an item there; `stored_shortcut` instead reads `None`
    /// as "not held", as its doc spells out.
    pub fn nominal_at(&self, id: Wid) -> Option<NominalPlace> {
        let run = self.run_at(id)?;
        match &run.place {
            StoredPlace::Root { name, key } => Some(NominalPlace::root(
                self.roots.shared_at(*name)?,
                self.stored_key(*key)?,
            )),
            StoredPlace::Child { parent, key } => {
                Some(NominalPlace::child(*parent, self.stored_key(*key)?))
            }
            StoredPlace::Collected => Some(NominalPlace::Collected),
        }
    }

    /// The shared key for a stored key index: `Some(None)` for an item with no key, `None`
    /// when the index does not resolve. Commit interns every key it stores and the table only
    /// grows, so a committed index always resolves; the `None` branch is unreachable through
    /// the public API and exists so a corrupt index fails closed.
    fn stored_key(&self, key: Option<u32>) -> Option<Option<Arc<str>>> {
        match key {
            None => Some(None),
            Some(index) => self.keys.shared_at(index).map(Some),
        }
    }

    fn run_at(&self, id: Wid) -> Option<&PlaceRun> {
        let runs = self.runs.get(&id.client)?;
        let candidate = runs.partition_point(|run| run.start <= id.clock);
        if candidate == 0 {
            return None;
        }
        let run = runs.get(candidate - 1)?;
        if id.clock < run.end { Some(run) } else { None }
    }

    /// The total depth stored for one clock, if the index knows it.
    pub fn depth_at(&self, id: Wid) -> Option<u32> {
        self.run_at(id).map(|run| run.depth)
    }

    /// The first clock after this client's stored ranges, 0 for an unseen client.
    pub fn known_clock(&self, client: u64) -> u32 {
        self.runs
            .get(&client)
            .and_then(|runs| runs.last())
            .map(|run| run.end)
            .unwrap_or(0)
    }

    /// Commits staged ranges. They arrive per client in clock order at or after the stored
    /// end, so each one merges into the last run when its place matches its neighbour.
    pub fn commit(&mut self, staged: StagedPlaces) {
        for range in staged.ranges {
            let place = match range.nominal {
                NominalPlace::Root { name, key } => StoredPlace::Root {
                    name: self.roots.intern_arc(name),
                    key: key.map(|key| self.keys.intern_arc(key)),
                },
                NominalPlace::Child { parent, key, .. } => StoredPlace::Child {
                    parent,
                    key: key.map(|name| self.keys.intern_arc(name)),
                },
                NominalPlace::Collected => StoredPlace::Collected,
            };
            let runs = self.runs.entry(range.client).or_default();
            match runs.last_mut() {
                Some(last)
                    if last.end == range.start
                        && last.place == place
                        && last.depth == range.depth =>
                {
                    last.end = range.end;
                }
                _ => runs.push(PlaceRun {
                    start: range.start,
                    end: range.end,
                    place,
                    depth: range.depth,
                }),
            }
        }
    }
}

/// The outcome of resolving one update against an index. Blocks are in wire order:
/// client entries in the order written, blocks in the order written within each.
#[derive(Debug, Clone, Default)]
pub struct Resolution {
    blocks: Vec<ResolvedBlock>,
    client_offsets: Vec<usize>,
    staged: StagedPlaces,
    added_roots: Vec<Wid>,
}

impl Resolution {
    pub fn blocks(&self) -> &[ResolvedBlock] {
        &self.blocks
    }

    pub fn staged(&self) -> &StagedPlaces {
        &self.staged
    }

    pub fn take_staged(&mut self) -> StagedPlaces {
        std::mem::take(&mut self.staged)
    }

    /// Ids of top-level type items this update added at a root.
    pub fn added_roots(&self) -> &[Wid] {
        &self.added_roots
    }

    /// The flat index of the wire block covering `id`, if the update carries it.
    pub fn flat_loc(&self, wire: &WireUpdate, id: Wid) -> Option<usize> {
        let (client, block) = wire.block_loc(id)?;
        let offset = self.client_offsets.get(client).copied()?;
        Some(offset + block)
    }

    pub fn resolved_at(&self, index: usize) -> Option<&ResolvedBlock> {
        self.blocks.get(index)
    }

    /// The exact place of any id: the update's own block when it carries the id, else the
    /// stored place with its parent's liveness read from the document now. The liveness
    /// cache lives outside the resolution so callers can hold the resolved blocks read-only
    /// while asking: the cache is the mutable part, the resolution is read-only.
    pub fn exact_place_of_id(
        &self,
        wire: &WireUpdate,
        index: &PlaceIndex,
        doc: &Doc,
        cache: &mut LivenessCache,
        id: Wid,
    ) -> Result<ExactPlace, HandlerViolation> {
        if let Some(flat) = self.flat_loc(wire, id)
            && let Some(resolved) = self.blocks.get(flat)
        {
            return Ok(resolved.exact.clone());
        }
        let nominal = index.nominal_at(id).ok_or(HandlerViolation::Structural)?;
        Ok(match nominal {
            NominalPlace::Root { .. } | NominalPlace::Collected => nominal,
            child @ NominalPlace::Child { parent, .. } => {
                if cache.is_live(doc, parent) {
                    child
                } else {
                    NominalPlace::Collected
                }
            }
        })
    }
}

/// Caches whether stored parent branches are live in a document, for one grammar pass.
/// Split from `Resolution` so a caller iterating resolved blocks immutably can still ask
/// for exact places without cloning the blocks.
#[derive(Debug, Clone, Default)]
pub struct LivenessCache {
    live: HashMap<Wid, bool>,
}

impl LivenessCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_live(&mut self, doc: &Doc, parent: Wid) -> bool {
        if let Some(live) = self.live.get(&parent) {
            return *live;
        }
        let txn = doc.transact();
        let live = live_branch(&txn, parent);
        self.live.insert(parent, live);
        live
    }
}

fn live_branch(txn: &impl ReadTxn, parent: Wid) -> bool {
    match BranchID::get_nested(txn, &parent.to_yrs_id()) {
        Some(branch) => !branch.is_deleted(),
        None => false,
    }
}

/// Whether the branch `parent` names is live, collected, or not a branch at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParentState {
    Live,
    Collected,
    NotBranch,
}

/// The ids an item names as its left and right neighbours and its parent, in wire
/// order: the one list the predecessor check and the dependency graph both walk.
fn neighbours(item: &WireItem) -> [Option<Wid>; 3] {
    [
        item.origin,
        item.right_origin,
        match item.parent {
            WireParent::Id(parent) => Some(parent),
            _ => None,
        },
    ]
}

struct Ctx<'a> {
    txn: yrs::Transaction<'a>,
    index: Option<&'a PlaceIndex>,
    wire: &'a WireUpdate,
    client_offsets: Vec<usize>,
    parent_live: HashMap<Wid, bool>,
    shared_names: InternTable,
    resolved: Vec<Option<ResolvedBlock>>,
}

impl<'a> Ctx<'a> {
    fn known_clock(&self, client: u64) -> u32 {
        // Without an index nothing is known: a build's encoded state starts every client at clock 0.
        self.index.map_or(0, |index| index.known_clock(client))
    }

    fn stored_nominal(&self, id: Wid) -> Option<NominalPlace> {
        self.index.and_then(|index| index.nominal_at(id))
    }

    /// The document already holds this id and the index says where it sits. `None` from
    /// `stored_nominal` (unseen clock, unresolvable stored root name, or unresolvable
    /// stored key) makes this false, which
    /// alone refuses nothing: `id_present`, `parent_state` and `place_of_id` fall through
    /// to the update's own block for the id and refuse only when it carries none either,
    /// `deps_of` keeps the wire dependency instead of skipping it, and the depth count in
    /// `compute_block` takes the in-update parent's depth instead of the stored one. It
    /// reaches a stored lookup in `place_of_id` only once this has returned true.
    fn stored_shortcut(&self, id: Wid) -> bool {
        self.index.is_some()
            && id.clock < self.known_clock(id.client)
            && self.stored_nominal(id).is_some()
    }

    fn wire_flat(&self, id: Wid) -> Option<usize> {
        let (client, block) = self.wire.block_loc(id)?;
        let offset = self.client_offsets.get(client).copied()?;
        Some(offset + block)
    }

    fn id_present(&self, id: Wid) -> bool {
        self.stored_shortcut(id) || self.wire.block_at(id).is_some()
    }

    /// The one shared `Arc` for a root name or attribute key in this update, so claims
    /// from different neighbours compare by pointer instead of by content. Goes through
    /// the same counted intern table as the index, so resolve counts too; a hit hashes
    /// the borrowed name and allocates nothing.
    fn intern_name(&mut self, name: &str) -> Arc<str> {
        self.shared_names.intern_str(name)
    }

    fn branch_live(&mut self, parent: Wid) -> bool {
        if let Some(live) = self.parent_live.get(&parent) {
            return *live;
        }
        let live = live_branch(&self.txn, parent);
        self.parent_live.insert(parent, live);
        live
    }

    fn parent_state(&mut self, parent: Wid) -> Result<ParentState, HandlerViolation> {
        if self.stored_shortcut(parent) {
            // A known parent that is not a live branch sits in collected ground: a deleted
            // type reads the same after a reload. A live item that is not a type cannot be
            // told apart cheaply; yrs refuses that apply itself and the room reloads.
            return Ok(if self.branch_live(parent) {
                ParentState::Live
            } else {
                ParentState::Collected
            });
        }
        let block = self
            .wire
            .block_at(parent)
            .ok_or(HandlerViolation::Structural)?;
        match &block.kind {
            WireBlockKind::Gc => Ok(ParentState::Collected),
            WireBlockKind::Item(item) => match &item.content {
                WireContent::Type(_) => {
                    let flat = self.wire_flat(parent).ok_or(HandlerViolation::Structural)?;
                    let resolved = self
                        .resolved
                        .get(flat)
                        .and_then(|entry| entry.as_ref())
                        .ok_or(HandlerViolation::Structural)?;
                    Ok(if resolved.exact == ExactPlace::Collected {
                        ParentState::Collected
                    } else {
                        ParentState::Live
                    })
                }
                _ => Ok(ParentState::NotBranch),
            },
        }
    }

    fn exact_of_child(
        &mut self,
        parent: Wid,
        key: Option<Arc<str>>,
    ) -> Result<ExactPlace, HandlerViolation> {
        match self.parent_state(parent)? {
            ParentState::Live => Ok(NominalPlace::child(parent, key)),
            ParentState::Collected => Ok(NominalPlace::Collected),
            ParentState::NotBranch => Err(HandlerViolation::Structural),
        }
    }

    fn exact_of_nominal(&mut self, nominal: &NominalPlace) -> Result<ExactPlace, HandlerViolation> {
        match nominal {
            NominalPlace::Root { name, key } => Ok(NominalPlace::root(name.clone(), key.clone())),
            NominalPlace::Collected => Ok(NominalPlace::Collected),
            NominalPlace::Child { parent, key, .. } => self.exact_of_child(*parent, key.clone()),
        }
    }

    fn place_of_id(&mut self, id: Wid) -> Result<(NominalPlace, ExactPlace), HandlerViolation> {
        if self.stored_shortcut(id) {
            let nominal = self
                .stored_nominal(id)
                .ok_or(HandlerViolation::Structural)?;
            let exact = self.exact_of_nominal(&nominal)?;
            return Ok((nominal, exact));
        }
        let flat = self.wire_flat(id).ok_or(HandlerViolation::Structural)?;
        let resolved = self
            .resolved
            .get(flat)
            .and_then(|entry| entry.as_ref())
            .ok_or(HandlerViolation::Structural)?;
        Ok((resolved.nominal.clone(), resolved.exact.clone()))
    }

    fn precheck(&self) -> Result<(), HandlerViolation> {
        // Refused here, before any interning or comparison: a longer key or root name
        // would be hashed and compared at a cost no later item can bound.
        for entry in &self.wire.clients {
            for block in &entry.blocks {
                if let Some(item) = block.item() {
                    if item
                        .parent_sub
                        .as_ref()
                        .is_some_and(|key| key.len() > MAX_PARENT_SUB_KEY_BYTES)
                    {
                        return Err(HandlerViolation::Structural);
                    }
                    if let WireParent::Root(name) = &item.parent
                        && name.len() > MAX_ROOT_NAME_BYTES
                    {
                        return Err(HandlerViolation::Structural);
                    }
                }
            }
        }
        for entry in &self.wire.clients {
            let known = self.known_clock(entry.client);
            if entry.start_clock > known {
                return Err(HandlerViolation::Structural);
            }
            // A skipped range must lie wholly within the known clocks. The room's gate is
            // looser: yrs does not integrate a Skip, so the room passes a Skip past the known
            // clock, including a trailing one, and a Skip-only entry. The index refuses both:
            // it is stricter than the room here because it stores only clocks it holds, and a
            // gap it stored as a hole would hide behind known_clock. A refused update is never
            // half-applied, so the cost is a rejected update, not a partial write.
            if entry.skipped.iter().any(|range| range.end > known) {
                return Err(HandlerViolation::Structural);
            }
        }
        for entry in &self.wire.delete_set {
            // A skipped gap past the known clock was refused above, so the end clock reaches
            // no clock that is neither carried by this update nor held by the index.
            let limit = self
                .known_clock(entry.client)
                .max(self.wire.end_clock(entry.client).unwrap_or(0));
            if entry.ranges.iter().any(|range| range.end > limit) {
                return Err(HandlerViolation::Structural);
            }
        }
        for entry in &self.wire.clients {
            for block in &entry.blocks {
                let Some(item) = block.item() else {
                    continue;
                };
                for neighbour in neighbours(item).into_iter().flatten() {
                    if !self.id_present(neighbour) {
                        return Err(HandlerViolation::Structural);
                    }
                    if neighbour.client == block.id.client && neighbour.clock >= block.id.clock {
                        return Err(HandlerViolation::Structural);
                    }
                }
            }
        }
        Ok(())
    }

    fn compute_block(&mut self, block: &WireBlock) -> Result<ResolvedBlock, HandlerViolation> {
        if block.is_gc() {
            return Ok(ResolvedBlock {
                nominal: NominalPlace::Collected,
                exact: ExactPlace::Collected,
                depth: 0,
            });
        }
        let item: &WireItem = block.item().ok_or(HandlerViolation::Structural)?;
        let mut claims: Vec<(NominalPlace, ExactPlace)> = Vec::new();
        match &item.parent {
            WireParent::Root(name) => {
                let shared = self.intern_name(name);
                let key = item.parent_sub.as_ref().map(|sub| self.intern_name(sub));
                claims.push((
                    NominalPlace::root(shared.clone(), key.clone()),
                    NominalPlace::root(shared, key),
                ));
            }
            WireParent::Id(parent) => {
                let key = item.parent_sub.as_ref().map(|sub| self.intern_name(sub));
                let exact = self.exact_of_child(*parent, key.clone())?;
                claims.push((NominalPlace::child(*parent, key), exact));
            }
            WireParent::Inherited => {}
        }
        if let Some(origin) = item.origin {
            claims.push(self.place_of_id(origin)?);
        }
        if let Some(right_origin) = item.right_origin {
            claims.push(self.place_of_id(right_origin)?);
        }
        // Only the new tail of a resent block is integrated, right after the last known
        // clock, so only that clock's stored place must agree with the claims: one lookup
        // instead of walking every stored run the block covers.
        let known = self.known_clock(block.id.client);
        if block.id.clock < known
            && let Some(index) = self.index
        {
            let at = Wid::new(block.id.client, block.end_clock().min(known) - 1);
            let nominal = index.nominal_at(at).ok_or(HandlerViolation::Structural)?;
            let exact = self.exact_of_nominal(&nominal)?;
            claims.push((nominal, exact));
        }
        let Some((first_nominal, exact)) = claims.first().cloned() else {
            return Err(HandlerViolation::Structural);
        };
        // Exact places must all agree. Nominal places may differ only where every claim is
        // exactly Collected: a stored GC range, a dead parent, and a neighbour in this
        // update all seat the item in collected ground, wherever they nominally came from.
        // When they differ the staged place is Collected, because no live parent is named.
        if claims.iter().any(|(_, other_exact)| *other_exact != exact) {
            return Err(HandlerViolation::Structural);
        }
        // Yjs writes a null right origin on keyed items, so one here means the writer
        // seated the item by a neighbour yrs would read under a different key. A root
        // map's keys count the same as a child map's.
        let keyed = matches!(
            &exact,
            NominalPlace::Child { key: Some(_), .. } | NominalPlace::Root { key: Some(_), .. }
        );
        if item.right_origin.is_some() && keyed {
            return Err(HandlerViolation::Structural);
        }
        let nominal = if claims.iter().all(|(other, _)| *other == first_nominal) {
            first_nominal
        } else {
            NominalPlace::Collected
        };
        let depth = match &nominal {
            NominalPlace::Root { .. } | NominalPlace::Collected => 1,
            NominalPlace::Child { parent, .. } => {
                let parent_depth = if self.stored_shortcut(*parent) {
                    self.index
                        .and_then(|index| index.depth_at(*parent))
                        .ok_or(HandlerViolation::Structural)?
                } else {
                    match self.wire_flat(*parent) {
                        Some(flat) => self
                            .resolved
                            .get(flat)
                            .and_then(|entry| entry.as_ref())
                            .map(|resolved| resolved.depth)
                            .ok_or(HandlerViolation::Structural)?,
                        None => 0,
                    }
                };
                parent_depth + 1
            }
        };
        if matches!(item.content, WireContent::Type(_)) && depth > MAX_NEW_TYPE_DEPTH {
            return Err(HandlerViolation::TooDeep);
        }
        Ok(ResolvedBlock {
            nominal,
            exact,
            depth,
        })
    }

    fn deps_of(&self, block: &WireBlock) -> Vec<usize> {
        let mut deps = Vec::new();
        let Some(item) = block.item() else {
            return deps;
        };
        for neighbour in neighbours(item).into_iter().flatten() {
            if self.stored_shortcut(neighbour) {
                continue;
            }
            if let Some(flat) = self.wire_flat(neighbour) {
                deps.push(flat);
            }
        }
        deps
    }
}

fn resolve_inner(
    doc: &Doc,
    index: Option<&PlaceIndex>,
    wire: &WireUpdate,
) -> Result<Resolution, HandlerViolation> {
    let txn = doc.transact();
    let mut client_offsets = Vec::with_capacity(wire.clients.len());
    let mut flats: Vec<&WireBlock> = Vec::new();
    for entry in &wire.clients {
        client_offsets.push(flats.len());
        flats.extend(entry.blocks.iter());
    }
    let count = flats.len();
    let mut ctx = Ctx {
        txn,
        index,
        wire,
        client_offsets: client_offsets.clone(),
        parent_live: HashMap::new(),
        shared_names: InternTable::new(),
        resolved: (0..count).map(|_| None).collect(),
    };
    ctx.precheck()?;
    // yrs integrates one client's blocks in order, so each block also depends on its
    // predecessor in the same entry: without that edge two clients waiting on each
    // other would pass here and fail only as pending at the apply.
    let mut deps_all: Vec<Vec<usize>> = Vec::with_capacity(count);
    let mut previous_client: Option<u64> = None;
    for (flat, block) in flats.iter().enumerate() {
        let mut deps = ctx.deps_of(block);
        if previous_client == Some(block.id.client) {
            deps.push(flat - 1);
        }
        previous_client = Some(block.id.client);
        deps_all.push(deps);
    }
    // 0 = untouched, 1 = on the stack, 2 = resolved. A neighbour still on the stack is a cycle.
    let mut state = vec![0_u8; count];
    for start in 0..count {
        if state.get(start) != Some(&0) {
            continue;
        }
        let mut stack = vec![start];
        if let Some(slot) = state.get_mut(start) {
            *slot = 1;
        }
        while let Some(&top) = stack.last() {
            if state.get(top) == Some(&2) {
                stack.pop();
                continue;
            }
            let deps = deps_all.get(top).cloned().unwrap_or_default();
            let mut pushed = false;
            for dep in deps {
                match state.get(dep) {
                    Some(0) => {
                        if let Some(slot) = state.get_mut(dep) {
                            *slot = 1;
                        }
                        stack.push(dep);
                        pushed = true;
                        break;
                    }
                    Some(1) => return Err(HandlerViolation::Structural),
                    _ => {}
                }
            }
            if pushed {
                continue;
            }
            let block = flats.get(top).ok_or(HandlerViolation::Structural)?;
            let resolved = ctx.compute_block(block)?;
            if let Some(slot) = ctx.resolved.get_mut(top) {
                *slot = Some(resolved);
            }
            if let Some(slot) = state.get_mut(top) {
                *slot = 2;
            }
            stack.pop();
        }
    }
    let mut blocks: Vec<ResolvedBlock> = Vec::with_capacity(count);
    for entry in ctx.resolved.into_iter() {
        blocks.push(entry.ok_or(HandlerViolation::Structural)?);
    }
    let mut staged = StagedPlaces::default();
    let mut added_roots = Vec::new();
    for (block, resolved) in flats.iter().zip(blocks.iter()) {
        let known = index.map_or(0, |index| index.known_clock(block.id.client));
        let new_start = block.id.clock.max(known);
        if block.end_clock() > new_start {
            staged.ranges.push(StagedRange {
                client: block.id.client,
                start: new_start,
                end: block.end_clock(),
                nominal: resolved.nominal.clone(),
                depth: resolved.depth,
            });
        }
        let is_type = matches!(
            block.item().map(|item| &item.content),
            Some(WireContent::Type(_))
        );
        if is_type
            && block.id.clock >= known
            && matches!(resolved.nominal, NominalPlace::Root { .. })
        {
            added_roots.push(block.id);
        }
    }
    Ok(Resolution {
        blocks,
        client_offsets,
        staged,
        added_roots,
    })
}

/// Resolves one update against the committed index, before anything is applied.
pub fn resolve_update(
    doc: &Doc,
    index: &PlaceIndex,
    wire: &WireUpdate,
) -> Result<Resolution, HandlerViolation> {
    resolve_inner(doc, Some(index), wire)
}

/// Builds the index of a loaded document from its own encoded state, decoded as a wire
/// update against an empty document. Every parent and neighbour is in that state, so the
/// same resolution that checks an update also seats the stored ranges.
pub fn resolve_build(
    doc: &Doc,
    wire: &WireUpdate,
) -> Result<(PlaceIndex, Resolution), HandlerViolation> {
    let resolution = resolve_inner(doc, None, wire)?;
    let mut index = PlaceIndex::empty();
    index.commit(resolution.staged().clone());
    Ok((index, resolution))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{StateVector, Update, XmlElementPrelim, XmlFragment};

    #[test]
    fn an_unresolvable_stored_key_fails_closed() {
        let src = Doc::new();
        let client = src.client_id().get();
        let fragment = src.get_or_insert_xml_fragment("default");
        let base = {
            let mut txn = src.transact_mut();
            fragment.push_back(&mut txn, XmlElementPrelim::empty("heading"));
            txn.encode_update_v1()
        };
        let doc = Doc::new();
        doc.transact_mut()
            .apply_update(Update::decode_v1(&base).expect("base decodes"))
            .expect("base applies");
        let state = {
            let txn = doc.transact();
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let (mut index, _) =
            resolve_build(&doc, &WireUpdate::decode(&state).expect("state decodes"))
                .expect("state resolves");
        // Commit only grows the key table, so corrupt the stored run directly: its key
        // index now points at no entry the table holds.
        let run = index
            .runs
            .get_mut(&client)
            .expect("client run")
            .first_mut()
            .expect("first run");
        assert!(matches!(run.place, StoredPlace::Root { .. }));
        if let StoredPlace::Root { key, .. } = &mut run.place {
            *key = Some(u32::MAX);
        }
        assert_eq!(index.nominal_at(Wid::new(client, 0)), None);
        let edit = {
            let mut txn = src.transact_mut();
            fragment.push_back(&mut txn, XmlElementPrelim::empty("heading"));
            txn.encode_update_v1()
        };
        let wire = WireUpdate::decode(&edit).expect("edit decodes");
        assert_eq!(
            resolve_update(&doc, &index, &wire).err(),
            Some(HandlerViolation::Structural)
        );
    }

    fn built_root_index() -> (u64, PlaceIndex) {
        let src = Doc::new();
        let client = src.client_id().get();
        let fragment = src.get_or_insert_xml_fragment("default");
        let base = {
            let mut txn = src.transact_mut();
            fragment.push_back(&mut txn, XmlElementPrelim::empty("heading"));
            txn.encode_update_v1()
        };
        let doc = Doc::new();
        doc.transact_mut()
            .apply_update(Update::decode_v1(&base).expect("base decodes"))
            .expect("base applies");
        let state = {
            let txn = doc.transact();
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let (index, _) = resolve_build(&doc, &WireUpdate::decode(&state).expect("state decodes"))
            .expect("state resolves");
        (client, index)
    }

    #[test]
    fn an_unresolvable_stored_root_name_fails_closed() {
        let (client, mut index) = built_root_index();
        assert!(matches!(
            index.nominal_at(Wid::new(client, 0)),
            Some(NominalPlace::Root { .. })
        ));
        // Commit only grows the root table, so corrupt the stored run directly: its
        // root-name index now points at no entry the table holds.
        let run = index
            .runs
            .get_mut(&client)
            .expect("client run")
            .first_mut()
            .expect("first run");
        assert!(matches!(run.place, StoredPlace::Root { .. }));
        if let StoredPlace::Root { name, .. } = &mut run.place {
            *name = u32::MAX;
        }
        assert_eq!(index.nominal_at(Wid::new(client, 0)), None);
    }

    #[test]
    fn an_unresolvable_stored_child_key_fails_closed() {
        let (client, mut index) = built_root_index();
        assert!(matches!(
            index.nominal_at(Wid::new(client, 0)),
            Some(NominalPlace::Root { .. })
        ));
        index.commit(StagedPlaces {
            ranges: vec![StagedRange {
                client,
                start: 1,
                end: 2,
                nominal: NominalPlace::child(
                    Wid::new(client, 0),
                    Some(std::sync::Arc::from("title")),
                ),
                depth: 2,
            }],
        });
        assert!(matches!(
            index.nominal_at(Wid::new(client, 1)),
            Some(NominalPlace::Child { .. })
        ));
        // Commit only grows the key table, so corrupt the stored run directly: its
        // key index now points at no entry the table holds.
        let run = index
            .runs
            .get_mut(&client)
            .expect("client run")
            .iter_mut()
            .find(|run| run.start == 1)
            .expect("child run");
        assert!(matches!(run.place, StoredPlace::Child { .. }));
        if let StoredPlace::Child { key, .. } = &mut run.place {
            *key = Some(u32::MAX);
        }
        assert_eq!(index.nominal_at(Wid::new(client, 1)), None);
    }
}
