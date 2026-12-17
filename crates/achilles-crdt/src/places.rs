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

/// The depth above which a type created by one update is refused: yrs deletes and collects
/// nested types recursively while applying, so a long chain in one update would overflow
/// its stack even though each level is small.
pub const MAX_NEW_TYPE_DEPTH: u32 = 64;

/// A place before liveness is read: what the neighbours claim, stored or in the update.
/// Root names are shared: an origin chain of 50,000 items under one huge root name must
/// not copy that name per item.
#[derive(Debug, Clone, Eq)]
pub enum NominalPlace {
    Root(Arc<str>),
    Child { parent: Wid, keyed: bool },
    Collected,
}

/// A place after liveness: a child of a branch that is not live sits in collected ground.
#[derive(Debug, Clone, Eq)]
pub enum ExactPlace {
    Root(Arc<str>),
    Child { parent: Wid, keyed: bool },
    Collected,
}

impl PartialEq for NominalPlace {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Root(left), Self::Root(right)) => Arc::ptr_eq(left, right) || left == right,
            (
                Self::Child {
                    parent: left_parent,
                    keyed: left_keyed,
                },
                Self::Child {
                    parent: right_parent,
                    keyed: right_keyed,
                },
            ) => left_parent == right_parent && left_keyed == right_keyed,
            (Self::Collected, Self::Collected) => true,
            _ => false,
        }
    }
}

impl PartialEq for ExactPlace {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Root(left), Self::Root(right)) => Arc::ptr_eq(left, right) || left == right,
            (
                Self::Child {
                    parent: left_parent,
                    keyed: left_keyed,
                },
                Self::Child {
                    parent: right_parent,
                    keyed: right_keyed,
                },
            ) => left_parent == right_parent && left_keyed == right_keyed,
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
    /// Depth of this block's type when it creates one, counted from a stored parent as 0.
    /// Meaningless for blocks that create no type.
    pub depth: u32,
}

/// One clock range and the place it was staged with, committed only after a good apply.
#[derive(Debug, Clone, PartialEq)]
pub struct StagedRange {
    pub client: u64,
    pub start: u32,
    pub end: u32,
    pub nominal: NominalPlace,
}

/// The ranges a successful check staged. Dropped uncommitted at the next check when the
/// apply or the validation after it never committed them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StagedPlaces {
    pub ranges: Vec<StagedRange>,
}

/// The place stored for one run of clocks. Equal adjacent runs merge, so a run stays small:
/// a root is a small integer into `roots`, not a string.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StoredPlace {
    Root(u32),
    Child { parent: Wid, keyed: bool },
    Collected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PlaceRun {
    start: u32,
    end: u32,
    place: StoredPlace,
}

/// Per client, a run-length map from clock ranges to places. Whether a stored parent
/// branch is live is read from the document at check time, never stored.
#[derive(Debug, Clone, Default)]
pub struct PlaceIndex {
    roots: Vec<Arc<str>>,
    runs: BTreeMap<u64, Vec<PlaceRun>>,
}

impl PlaceIndex {
    pub fn empty() -> Self {
        Self::default()
    }

    fn intern_root(&mut self, name: &Arc<str>) -> u32 {
        if let Some(index) = self
            .roots
            .iter()
            .position(|root| root.as_ref() == name.as_ref())
        {
            return u32::try_from(index).unwrap_or(u32::MAX);
        }
        self.roots.push(name.clone());
        u32::try_from(self.roots.len() - 1).unwrap_or(u32::MAX)
    }

    fn root_name(&self, index: u32) -> Option<&Arc<str>> {
        self.roots.get(index as usize)
    }

    /// The stored place of one clock, before liveness is read.
    pub fn nominal_at(&self, id: Wid) -> Option<NominalPlace> {
        let run = self.run_at(id)?;
        match &run.place {
            StoredPlace::Root(index) => Some(NominalPlace::Root(self.root_name(*index)?.clone())),
            StoredPlace::Child { parent, keyed } => Some(NominalPlace::Child {
                parent: *parent,
                keyed: *keyed,
            }),
            StoredPlace::Collected => Some(NominalPlace::Collected),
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

    /// The runs overlapping `[start, end)` for one client, in clock order. Runs are
    /// sorted and disjoint, so the first overlapping run is a binary search away and
    /// the walk stops at the interval's end instead of scanning the client's whole map.
    fn overlapping_runs(&self, client: u64, start: u32, end: u32) -> Vec<&PlaceRun> {
        let Some(runs) = self.runs.get(&client) else {
            return Vec::new();
        };
        let from = runs.partition_point(|run| run.end <= start);
        let Some(rest) = runs.get(from..) else {
            return Vec::new();
        };
        rest.iter().take_while(|run| run.start < end).collect()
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
                NominalPlace::Root(name) => StoredPlace::Root(self.intern_root(&name)),
                NominalPlace::Child { parent, keyed } => StoredPlace::Child { parent, keyed },
                NominalPlace::Collected => StoredPlace::Collected,
            };
            let runs = self.runs.entry(range.client).or_default();
            match runs.last_mut() {
                Some(last) if last.end == range.start && last.place == place => {
                    last.end = range.end;
                }
                _ => runs.push(PlaceRun {
                    start: range.start,
                    end: range.end,
                    place,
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
            NominalPlace::Root(name) => ExactPlace::Root(name),
            NominalPlace::Collected => ExactPlace::Collected,
            NominalPlace::Child { parent, keyed } => {
                if cache.is_live(doc, parent) {
                    ExactPlace::Child { parent, keyed }
                } else {
                    ExactPlace::Collected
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

struct Ctx<'a> {
    txn: yrs::Transaction<'a>,
    index: Option<&'a PlaceIndex>,
    wire: &'a WireUpdate,
    client_offsets: Vec<usize>,
    known: HashMap<u64, u32>,
    parent_live: HashMap<Wid, bool>,
    resolved: Vec<Option<ResolvedBlock>>,
}

impl<'a> Ctx<'a> {
    fn known_clock(&self, client: u64) -> u32 {
        self.known.get(&client).copied().unwrap_or(0)
    }

    fn stored_nominal(&self, id: Wid) -> Option<NominalPlace> {
        self.index.and_then(|index| index.nominal_at(id))
    }

    /// The document already holds this id and the index says where it sits.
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

    fn exact_of_child(&mut self, parent: Wid, keyed: bool) -> Result<ExactPlace, HandlerViolation> {
        match self.parent_state(parent)? {
            ParentState::Live => Ok(ExactPlace::Child { parent, keyed }),
            ParentState::Collected => Ok(ExactPlace::Collected),
            ParentState::NotBranch => Err(HandlerViolation::Structural),
        }
    }

    fn exact_of_nominal(&mut self, nominal: &NominalPlace) -> Result<ExactPlace, HandlerViolation> {
        match nominal {
            NominalPlace::Root(name) => Ok(ExactPlace::Root(name.clone())),
            NominalPlace::Collected => Ok(ExactPlace::Collected),
            NominalPlace::Child { parent, keyed } => self.exact_of_child(*parent, *keyed),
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
        for entry in &self.wire.clients {
            if entry.start_clock > self.known_clock(entry.client) {
                return Err(HandlerViolation::Structural);
            }
        }
        for entry in &self.wire.delete_set {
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
                let mut neighbours: Vec<Wid> = Vec::new();
                if let Some(origin) = item.origin {
                    neighbours.push(origin);
                }
                if let Some(right_origin) = item.right_origin {
                    neighbours.push(right_origin);
                }
                if let WireParent::Id(parent) = item.parent {
                    neighbours.push(parent);
                }
                for neighbour in neighbours {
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
                let shared: Arc<str> = Arc::from(name.as_str());
                claims.push((NominalPlace::Root(shared.clone()), ExactPlace::Root(shared)));
            }
            WireParent::Id(parent) => {
                let keyed = item.parent_sub.is_some();
                let exact = self.exact_of_child(*parent, keyed)?;
                claims.push((
                    NominalPlace::Child {
                        parent: *parent,
                        keyed,
                    },
                    exact,
                ));
            }
            WireParent::Inherited => {}
        }
        if let Some(origin) = item.origin {
            claims.push(self.place_of_id(origin)?);
        }
        if let Some(right_origin) = item.right_origin {
            claims.push(self.place_of_id(right_origin)?);
        }
        // The known part of a resent block seats its new tail wherever the document
        // already has it, whatever this copy of the block claims.
        let known = self.known_clock(block.id.client);
        if block.id.clock < known {
            let overlap_end = block.end_clock().min(known);
            if let Some(index) = self.index {
                for run in index.overlapping_runs(block.id.client, block.id.clock, overlap_end) {
                    let at = Wid::new(block.id.client, run.start.max(block.id.clock));
                    let nominal = index.nominal_at(at).ok_or(HandlerViolation::Structural)?;
                    let exact = self.exact_of_nominal(&nominal)?;
                    claims.push((nominal, exact));
                }
            }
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
        let nominal = if claims.iter().all(|(other, _)| *other == first_nominal) {
            first_nominal
        } else {
            NominalPlace::Collected
        };
        let depth = match &nominal {
            NominalPlace::Root(_) | NominalPlace::Collected => 1,
            NominalPlace::Child { parent, .. } => {
                let parent_depth = if self.stored_shortcut(*parent) {
                    0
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
        let mut neighbours: Vec<Wid> = Vec::new();
        if let Some(origin) = item.origin {
            neighbours.push(origin);
        }
        if let Some(right_origin) = item.right_origin {
            neighbours.push(right_origin);
        }
        if let WireParent::Id(parent) = item.parent {
            neighbours.push(parent);
        }
        for neighbour in neighbours {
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
    let mut known: HashMap<u64, u32> = HashMap::new();
    if index.is_some() {
        for (client, clock) in txn.state_vector().iter() {
            known.insert(client.get(), *clock);
        }
    }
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
        known,
        parent_live: HashMap::new(),
        resolved: (0..count).map(|_| None).collect(),
    };
    ctx.precheck()?;
    let deps_all: Vec<Vec<usize>> = flats.iter().map(|block| ctx.deps_of(block)).collect();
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
        let known = if index.is_some() {
            ctx.known.get(&block.id.client).copied().unwrap_or(0)
        } else {
            0
        };
        let new_start = block.id.clock.max(known);
        if block.end_clock() > new_start {
            staged.ranges.push(StagedRange {
                client: block.id.client,
                start: new_start,
                end: block.end_clock(),
                nominal: resolved.nominal.clone(),
            });
        }
        let is_type = matches!(
            block.item().map(|item| &item.content),
            Some(WireContent::Type(_))
        );
        if is_type && block.id.clock >= known && matches!(resolved.nominal, NominalPlace::Root(_)) {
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
