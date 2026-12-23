//! A bounded decoder for v1 updates (W4-3). The room reads an update with
//! this decoder before yrs sees the bytes: yrs's own decode walks `Any` values recursively with
//! no depth limit, so a deeply nested array would overflow the stack and abort the process.
//! This decoder never calls `Update::decode_v1`, `ItemContent::decode` or `Any::decode`. It is
//! generic: it reports type refs it does not adopt and leaves their refusal to the caller's
//! grammar. Every length is checked against the bytes actually present before anything is
//! allocated for it, and varints that overflow their target width are refused rather than
//! wrapped the way yrs wraps them, so the check and the later apply read the same numbers.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

/// The largest integer a canonical varint here may hold: 2^53 - 1, as lib0 and Yjs bound theirs.
/// Client ids ride in the same varints, so this bound is also the client-id bound: anything at
/// or above 2^53, which yrs would mask onto another client's id, never reaches a client field.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
/// The deepest `Any` nesting the decoder walks. Mirrors the converter's depth bound.
pub const MAX_ANY_DEPTH: usize = 64;
/// yrs computes block offsets in `i32`, so a clock range ending past this cannot be trusted.
const I32_MAX: u64 = i32::MAX as u64;

const BLOCK_GC: u8 = 0;
const BLOCK_DELETED: u8 = 1;
const BLOCK_STRING: u8 = 4;
const BLOCK_FORMAT: u8 = 6;
const BLOCK_TYPE: u8 = 7;
const BLOCK_ANY: u8 = 8;
const BLOCK_SKIP: u8 = 10;

const HAS_ORIGIN: u8 = 0b1000_0000;
const HAS_RIGHT_ORIGIN: u8 = 0b0100_0000;
const HAS_PARENT_SUB: u8 = 0b0010_0000;
/// Bit 4 is part of the ref number for Yjs (5 bits) but masked away by yrs (4 bits).
const INFO_BIT_4: u8 = 0b0001_0000;

const TYPE_REF_ARRAY: u8 = 0;
const TYPE_REF_MAP: u8 = 1;
const TYPE_REF_TEXT: u8 = 2;
const TYPE_REF_XML_ELEMENT: u8 = 3;
const TYPE_REF_XML_FRAGMENT: u8 = 4;
const TYPE_REF_XML_TEXT: u8 = 6;
// Ref 5 (XmlHook) is refused in `read_type_ref`: Yjs reads a hook-name key after the ref
// and yrs reads no payload for it, so the two readers disagree on the bytes that follow.
// Refs 9 (Doc) and 15 (undefined) are refused too: Yjs has no reader for them, so
// reporting them as data would pass bytes no Yjs client can read back.

/// One block address: a raw client id and a clock. Mirrors `yrs::ID` without its masking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Wid {
    pub client: u64,
    pub clock: u32,
}

impl Wid {
    pub fn new(client: u64, clock: u32) -> Self {
        Self { client, clock }
    }

    /// The yrs id for this address. Callers only convert ids the decoder already checked.
    pub fn to_yrs_id(self) -> yrs::ID {
        yrs::ID::new(yrs::ClientID::new(self.client), self.clock)
    }

    pub fn from_yrs_id(id: &yrs::ID) -> Self {
        Self {
            client: id.client.get(),
            clock: id.clock,
        }
    }
}

/// Why a wire update was refused. Carries no document content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WireError {
    #[error("update ended early")]
    Truncated,
    #[error("update has trailing bytes")]
    TrailingBytes,
    #[error("client listed twice")]
    DuplicateClient,
    #[error("block has no length")]
    EmptyBlock,
    #[error("clock range passes the limit")]
    ClockOverflow,
    #[error("info bit 0x10 is set")]
    InfoBit4,
    #[error("gc or skip block carries flag bits")]
    BadGcSkipFlags,
    #[error("parent info is neither 0 nor 1")]
    BadParentInfo,
    #[error("unsupported content kind")]
    UnsupportedContent,
    #[error("unsupported type ref")]
    UnsupportedTypeRef,
    #[error("bad any tag")]
    BadAnyTag,
    #[error("any is nested too deep")]
    AnyTooDeep,
    #[error("invalid utf-8 string")]
    BadUtf8,
    #[error("invalid json value")]
    BadJson,
    #[error("length does not fit")]
    LengthOverflow,
    #[error("varint is not in canonical form")]
    NonCanonicalVarint,
    #[error("delete range is empty")]
    EmptyDeleteRange,
    #[error("delete ranges overlap or are out of order")]
    OverlappingDeleteRange,
}

/// A decoded v1 update: the blocks per client, in wire order, plus the delete set.
#[derive(Debug, Clone, PartialEq)]
pub struct WireUpdate {
    pub clients: Vec<WireClient>,
    pub delete_set: Vec<WireDeleteClient>,
    /// Client id to position in `clients`, built by the decoder. Lookups by client go
    /// through these maps: scanning every client entry per lookup is quadratic in the
    /// number of clients a hostile frame can carry.
    block_index: HashMap<u64, usize>,
    delete_index: HashMap<u64, usize>,
    /// The decoded bytes: `Any` values are read back from them, never stored as a tree.
    bytes: Vec<u8>,
}

/// One client's entry in an update. Its clocks cover `[start_clock, end_clock)` minus
/// `skipped`: the carried blocks plus the gaps `Skip` blocks stepped over.
#[derive(Debug, Clone, PartialEq)]
pub struct WireClient {
    pub client: u64,
    pub start_clock: u32,
    pub blocks: Vec<WireBlock>,
    /// The half-open ranges `[start, end)` each `Skip` block stepped over, in clock
    /// order, in the same range type the delete set uses.
    pub skipped: Vec<Range<u32>>,
}

impl WireClient {
    /// The first clock after this client's last block (its start when it has none).
    pub fn end_clock(&self) -> u32 {
        match self.blocks.last() {
            Some(block) => block.id.clock + block.len,
            None => self.start_clock,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireDeleteClient {
    pub client: u64,
    pub ranges: Vec<Range<u32>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireBlock {
    pub id: Wid,
    pub len: u32,
    pub kind: WireBlockKind,
}

impl WireBlock {
    pub fn end_clock(&self) -> u32 {
        self.id.clock + self.len
    }

    pub fn covers(&self, id: Wid) -> bool {
        id.client == self.id.client && id.clock >= self.id.clock && id.clock < self.end_clock()
    }

    pub fn item(&self) -> Option<&WireItem> {
        match &self.kind {
            WireBlockKind::Gc => None,
            WireBlockKind::Item(item) => Some(item),
        }
    }

    pub fn is_gc(&self) -> bool {
        matches!(self.kind, WireBlockKind::Gc)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireBlockKind {
    Gc,
    Item(WireItem),
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireItem {
    pub origin: Option<Wid>,
    pub right_origin: Option<Wid>,
    /// The parent as written. `Inherited` when an origin is present, because the wire then
    /// carries no parent info and the reader copies the neighbour's parent instead.
    pub parent: WireParent,
    /// The key string as written. Always `None` when an origin is present: both writers keep
    /// the flag bit set there but write no string, and both readers ignore it.
    pub parent_sub: Option<String>,
    pub content: WireContent,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireParent {
    Root(String),
    Id(Wid),
    Inherited,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireContent {
    Deleted,
    Text(String),
    Format { key: String, value_json: String },
    Any(AnyValues),
    Type(WireTypeRef),
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireTypeRef {
    XmlElement(String),
    XmlText,
    /// Any other ref number yrs knows. The decoder reports it; the grammar refuses it.
    Other(u8),
}

/// What the grammar needs to know about an `Any` content block: how many values it
/// holds, whether a buffer or a `BigInt` occurs anywhere inside them, and where they lie.
/// The values themselves are walked and discarded by the decoder, so a large array of nulls
/// costs its input bytes, not a stored tree many times their size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnyValues {
    pub count: u32,
    pub has_buffer: bool,
    pub has_bigint: bool,
    /// The bytes of the `count` encoded values in the update, without the count itself.
    pub bytes: Range<usize>,
}

impl WireUpdate {
    /// The encoded values of an `Any` block of this update, one after the other. The decoder
    /// walked them, so they are whole and at most [`MAX_ANY_DEPTH`] deep.
    pub fn any_bytes(&self, values: &AnyValues) -> Option<&[u8]> {
        self.bytes.get(values.bytes.clone())
    }

    /// The location `(client entry, block)` of the block covering `id`, if the update has one.
    pub fn block_loc(&self, id: Wid) -> Option<(usize, usize)> {
        let entry_index = *self.block_index.get(&id.client)?;
        let entry = self.clients.get(entry_index)?;
        if entry.blocks.is_empty() {
            return None;
        }
        let blocks = &entry.blocks;
        let candidate = blocks.partition_point(|block| block.id.clock <= id.clock);
        if candidate == 0 {
            return None;
        }
        let block_index = candidate - 1;
        let block = blocks.get(block_index)?;
        if block.covers(id) {
            Some((entry_index, block_index))
        } else {
            None
        }
    }

    pub fn block_at(&self, id: Wid) -> Option<&WireBlock> {
        let (client, block) = self.block_loc(id)?;
        self.clients
            .get(client)
            .and_then(|entry| entry.blocks.get(block))
    }

    /// Whether `clock` for `client` lies in this update's blocks or its delete set.
    pub fn covers(&self, client: u64, clock: u32) -> bool {
        self.block_at(Wid::new(client, clock)).is_some() || self.delete_contains(client, clock)
    }

    /// Whether `clock` for `client` lies in this update's delete set.
    pub fn delete_contains(&self, client: u64, clock: u32) -> bool {
        let Some(ranges) = self.delete_ranges(client) else {
            return false;
        };
        let candidate = ranges.partition_point(|range| range.start <= clock);
        candidate > 0
            && ranges
                .get(candidate - 1)
                .is_some_and(|range| clock < range.end)
    }

    /// Whether every clock in `[start, end)` for `client` lies in the delete set. Ranges
    /// are sorted and merged, so this walks only the ranges that overlap the interval.
    pub fn range_wholly_deleted(&self, client: u64, start: u32, end: u32) -> bool {
        let Some(ranges) = self.delete_ranges(client) else {
            return false;
        };
        let mut current = start;
        let mut index = ranges.partition_point(|range| range.end <= start);
        while current < end {
            let Some(range) = ranges.get(index) else {
                return false;
            };
            if range.start > current {
                return false;
            }
            current = range.end;
            index += 1;
        }
        current >= end
    }

    fn delete_ranges(&self, client: u64) -> Option<&[Range<u32>]> {
        let index = *self.delete_index.get(&client)?;
        Some(&self.delete_set.get(index)?.ranges)
    }

    /// Every block in wire order: client entries in the order written, blocks in order.
    pub fn iter_blocks(&self) -> impl Iterator<Item = &WireBlock> {
        self.clients.iter().flat_map(|entry| entry.blocks.iter())
    }

    /// The first clock after this client's blocks in the update, if the client is listed.
    pub fn end_clock(&self, client: u64) -> Option<u32> {
        let index = *self.block_index.get(&client)?;
        self.clients.get(index).map(|entry| entry.end_clock())
    }
}

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> Result<u8, WireError> {
        let byte = self
            .buf
            .get(self.pos)
            .copied()
            .ok_or(WireError::Truncated)?;
        self.pos += 1;
        Ok(byte)
    }

    fn read_exact(&mut self, len: usize) -> Result<&'a [u8], WireError> {
        let end = self.pos.checked_add(len).ok_or(WireError::Truncated)?;
        let slice = self.buf.get(self.pos..end).ok_or(WireError::Truncated)?;
        self.pos = end;
        Ok(slice)
    }

    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }

    /// Reads one varuint in canonical form only, at most 2^53 - 1: no encoder writes a longer
    /// form or a larger value, and Yjs throws on the larger ones instead of reading them.
    fn read_var_u64(&mut self) -> Result<u64, WireError> {
        let mut num: u64 = 0;
        let mut shift: u32 = 0;
        let mut bytes: u32 = 0;
        loop {
            let byte = self.read_u8()?;
            bytes += 1;
            let chunk = u64::from(byte & 0b0111_1111);
            if shift >= 64 {
                if chunk != 0 {
                    return Err(WireError::LengthOverflow);
                }
            } else if shift == 63 && chunk > 1 {
                return Err(WireError::LengthOverflow);
            } else {
                num |= chunk << shift;
            }
            if byte < 0b1000_0000 {
                if bytes > 1 && byte == 0 {
                    return Err(WireError::NonCanonicalVarint);
                }
                if num > MAX_SAFE_INTEGER {
                    return Err(WireError::LengthOverflow);
                }
                return Ok(num);
            }
            shift += 7;
            if shift > 70 {
                return Err(WireError::LengthOverflow);
            }
        }
    }

    fn read_var_u32(&mut self) -> Result<u32, WireError> {
        u32::try_from(self.read_var_u64()?).map_err(|_| WireError::LengthOverflow)
    }

    /// The lib0 signed varint, in canonical form only with magnitude at most 2^53 - 1: yrs
    /// wraps the magnitude past `i64` and panics negating it in debug, so it is never trusted.
    fn read_var_i64(&mut self) -> Result<i64, WireError> {
        let first = self.read_u8()?;
        let negative = first & 0b0100_0000 != 0;
        let mut magnitude = u64::from(first & 0b0011_1111);
        if first & 0b1000_0000 == 0 {
            let value = magnitude as i64;
            return Ok(if negative { -value } else { value });
        }
        let mut shift: u32 = 6;
        let mut bytes: u32 = 1;
        loop {
            let byte = self.read_u8()?;
            bytes += 1;
            let chunk = u64::from(byte & 0b0111_1111);
            if shift >= 64 {
                if chunk != 0 {
                    return Err(WireError::LengthOverflow);
                }
            } else if chunk > (u64::MAX >> shift) {
                return Err(WireError::LengthOverflow);
            } else {
                magnitude |= chunk << shift;
            }
            shift += 7;
            if byte < 0b1000_0000 {
                if bytes > 1 && byte == 0 {
                    return Err(WireError::NonCanonicalVarint);
                }
                if magnitude > MAX_SAFE_INTEGER {
                    return Err(WireError::LengthOverflow);
                }
                let value = magnitude as i64;
                return Ok(if negative { -value } else { value });
            }
            if shift > 70 {
                return Err(WireError::LengthOverflow);
            }
        }
    }

    /// Reads a client id. `read_var_u64` already refuses anything above 2^53 - 1, so no
    /// further client bound can fire here.
    fn read_client(&mut self) -> Result<u64, WireError> {
        self.read_var_u64()
    }

    fn read_id(&mut self) -> Result<Wid, WireError> {
        let client = self.read_client()?;
        let clock = self.read_var_u32()?;
        Ok(Wid::new(client, clock))
    }

    fn read_string(&mut self) -> Result<String, WireError> {
        let len = self.read_var_u32()? as usize;
        if len > self.remaining() {
            return Err(WireError::Truncated);
        }
        let bytes = self.read_exact(len)?;
        let text = std::str::from_utf8(bytes).map_err(|_| WireError::BadUtf8)?;
        Ok(text.to_owned())
    }

    /// Validates and skips a string without allocating it: `Any` payloads are discarded.
    fn skip_string(&mut self) -> Result<(), WireError> {
        let len = self.read_var_u32()? as usize;
        if len > self.remaining() {
            return Err(WireError::Truncated);
        }
        let bytes = self.read_exact(len)?;
        std::str::from_utf8(bytes).map_err(|_| WireError::BadUtf8)?;
        Ok(())
    }

    /// Skips a variable buffer after checking its bytes exist. Nothing is allocated for it.
    fn skip_buf(&mut self) -> Result<(), WireError> {
        let len = self.read_var_u32()? as usize;
        if len > self.remaining() {
            return Err(WireError::Truncated);
        }
        self.pos += len;
        Ok(())
    }

    fn read_f32(&mut self) -> Result<f32, WireError> {
        let bytes = self.read_exact(4)?;
        let mut arr = [0_u8; 4];
        arr.copy_from_slice(bytes);
        Ok(f32::from_be_bytes(arr))
    }

    fn read_f64(&mut self) -> Result<f64, WireError> {
        let bytes = self.read_exact(8)?;
        let mut arr = [0_u8; 8];
        arr.copy_from_slice(bytes);
        Ok(f64::from_be_bytes(arr))
    }

    fn read_i64_be(&mut self) -> Result<i64, WireError> {
        let bytes = self.read_exact(8)?;
        let mut arr = [0_u8; 8];
        arr.copy_from_slice(bytes);
        Ok(i64::from_be_bytes(arr))
    }
}

enum AnyFrame {
    Array {
        remaining: u64,
    },
    Map {
        remaining: u64,
        /// Whether this entry's key string has been read and its value is next.
        key_read: bool,
    },
}

/// Walks one `Any` value with a stack of remaining counts, discarding every payload
/// except whether a buffer or a `BigInt` occurs. The depth limit is checked before a
/// container frame is pushed, and counts are never pre-allocated: every element read
/// consumes input bytes, so a huge declared count reaches the end of the input first.
fn read_any_summary(
    cursor: &mut Cursor<'_>,
    has_buffer: &mut bool,
    has_bigint: &mut bool,
) -> Result<(), WireError> {
    let mut stack: Vec<AnyFrame> = Vec::new();
    loop {
        if let Some(AnyFrame::Map { key_read, .. }) = stack.last_mut()
            && !*key_read
        {
            cursor.skip_string()?;
            *key_read = true;
        }
        let tag = cursor.read_u8()?;
        match tag {
            127 | 126 | 121 | 120 => {}
            125 => {
                cursor.read_var_i64()?;
            }
            124 => {
                cursor.read_f32()?;
            }
            123 => {
                cursor.read_f64()?;
            }
            122 => {
                cursor.read_i64_be()?;
                *has_bigint = true;
            }
            119 => {
                cursor.skip_string()?;
            }
            116 => {
                cursor.skip_buf()?;
                *has_buffer = true;
            }
            117 => {
                if stack.len() >= MAX_ANY_DEPTH {
                    return Err(WireError::AnyTooDeep);
                }
                let len = cursor.read_var_u64()?;
                if len > 0 {
                    stack.push(AnyFrame::Array { remaining: len });
                    continue;
                }
            }
            118 => {
                if stack.len() >= MAX_ANY_DEPTH {
                    return Err(WireError::AnyTooDeep);
                }
                let len = cursor.read_var_u64()?;
                if len > 0 {
                    stack.push(AnyFrame::Map {
                        remaining: len,
                        key_read: false,
                    });
                    continue;
                }
            }
            _ => return Err(WireError::BadAnyTag),
        }
        // One value is complete. Deliver it into the open containers; a container
        // whose count reaches zero is itself a completed value for its parent.
        loop {
            match stack.last_mut() {
                None => return Ok(()),
                Some(AnyFrame::Array { remaining }) => {
                    *remaining -= 1;
                    if *remaining > 0 {
                        break;
                    }
                    stack.pop();
                }
                Some(AnyFrame::Map {
                    remaining,
                    key_read,
                }) => {
                    *remaining -= 1;
                    *key_read = false;
                    if *remaining > 0 {
                        break;
                    }
                    stack.pop();
                }
            }
        }
    }
}

fn read_type_ref(cursor: &mut Cursor<'_>) -> Result<WireTypeRef, WireError> {
    let tag = cursor.read_u8()?;
    match tag {
        TYPE_REF_XML_ELEMENT => Ok(WireTypeRef::XmlElement(cursor.read_string()?)),
        TYPE_REF_XML_TEXT => Ok(WireTypeRef::XmlText),
        TYPE_REF_ARRAY | TYPE_REF_MAP | TYPE_REF_TEXT | TYPE_REF_XML_FRAGMENT => {
            Ok(WireTypeRef::Other(tag))
        }
        // 7 is the weak-link ref, whose payload this build of yrs does not read either.
        _ => Err(WireError::UnsupportedTypeRef),
    }
}

fn utf16_len(text: &str) -> Result<u32, WireError> {
    u32::try_from(text.encode_utf16().count()).map_err(|_| WireError::LengthOverflow)
}

/// Reads one item content by ref number and returns its clock length, counted as yrs counts
/// it: strings in UTF-16 units, `Any` by its value count, everything else here as one.
fn read_content(cursor: &mut Cursor<'_>, ref_number: u8) -> Result<(WireContent, u32), WireError> {
    match ref_number {
        BLOCK_DELETED => {
            let len = cursor.read_var_u32()?;
            Ok((WireContent::Deleted, len))
        }
        BLOCK_STRING => {
            let text = cursor.read_string()?;
            let len = utf16_len(&text)?;
            Ok((WireContent::Text(text), len))
        }
        BLOCK_FORMAT => {
            let key = cursor.read_string()?;
            let value_json = cursor.read_string()?;
            // Keep the JSON text, but prove it parses now: serde_json has its own depth
            // limit, and the apply would fail on it later anyway.
            serde_json::from_str::<serde_json::Value>(&value_json)
                .map_err(|_| WireError::BadJson)?;
            Ok((WireContent::Format { key, value_json }, 1))
        }
        BLOCK_TYPE => Ok((WireContent::Type(read_type_ref(cursor)?), 1)),
        BLOCK_ANY => {
            let count = cursor.read_var_u64()?;
            let len = u32::try_from(count).map_err(|_| WireError::LengthOverflow)?;
            let mut has_buffer = false;
            let mut has_bigint = false;
            let start = cursor.pos;
            for _ in 0..count {
                read_any_summary(cursor, &mut has_buffer, &mut has_bigint)?;
            }
            Ok((
                WireContent::Any(AnyValues {
                    count: len,
                    has_buffer,
                    has_bigint,
                    bytes: start..cursor.pos,
                }),
                len,
            ))
        }
        // JSON, Binary, Embed, Doc and Move contents have no place in a checked update.
        _ => Err(WireError::UnsupportedContent),
    }
}

fn check_block_len(clock: u64, len: u32) -> Result<u32, WireError> {
    if len == 0 {
        return Err(WireError::EmptyBlock);
    }
    if clock + u64::from(len) > I32_MAX {
        return Err(WireError::ClockOverflow);
    }
    Ok(len)
}

impl WireUpdate {
    /// Decodes a v1 update, refusing every shape the check cannot safely reason about.
    ///
    /// Memory: retained memory is set by the smallest blocks. The worst case is a
    /// single client of minimal two-byte GC blocks: one `WireBlock` (168 bytes,
    /// pinned by test) per block, about 84 bytes retained per input byte — 84 MiB
    /// of blocks for a 1 MiB frame, before the per-client hash indexes. The
    /// transient peak while that `Vec` grows is higher: when it grows from 2^18
    /// to 2^19 slots (the pinned 524,284-block frame), the old and new buffers
    /// coexist — about 44 MB + 88 MB = 132 MB, about 1.5× the retained figure
    /// and about 126 bytes per input byte. At the other extreme, one minimal
    /// block per client (152,154 clients in a 1 MiB frame) retains one block per
    /// client once decoded vectors are shrunk to fit: measured about 34 bytes
    /// per input byte for blocks plus client entries. Both figures gain one byte per
    /// input byte, because the update keeps a copy of its bytes. This decoder imposes no
    /// byte cap of its own; the bound is the caller's per-update cap
    /// (`CrdtConfig::max_update_bytes`, 1 MiB by default), which bounds both the
    /// retained memory and the transient growth peak at that scale. Callers must
    /// not pass more than their cap.
    pub fn decode(bytes: &[u8]) -> Result<Self, WireError> {
        let mut cursor = Cursor::new(bytes);
        let num_clients = cursor.read_var_u64()?;
        let mut seen_clients: HashSet<u64> = HashSet::new();
        let mut clients = Vec::new();
        let mut block_index: HashMap<u64, usize> = HashMap::new();
        for _ in 0..num_clients {
            let num_blocks = cursor.read_var_u64()?;
            let client = cursor.read_client()?;
            if !seen_clients.insert(client) {
                return Err(WireError::DuplicateClient);
            }
            let start_clock = cursor.read_var_u32()?;
            let mut clock = u64::from(start_clock);
            let mut blocks = Vec::new();
            let mut skipped: Vec<Range<u32>> = Vec::new();
            for _ in 0..num_blocks {
                let info = cursor.read_u8()?;
                if info & INFO_BIT_4 != 0 {
                    return Err(WireError::InfoBit4);
                }
                let ref_number = info & 0b0000_1111;
                match ref_number {
                    BLOCK_GC => {
                        if info != BLOCK_GC {
                            return Err(WireError::BadGcSkipFlags);
                        }
                        let len = check_block_len(clock, cursor.read_var_u32()?)?;
                        blocks.push(WireBlock {
                            id: Wid::new(client, clock as u32),
                            len,
                            kind: WireBlockKind::Gc,
                        });
                        clock += u64::from(len);
                    }
                    BLOCK_SKIP => {
                        if info != BLOCK_SKIP {
                            return Err(WireError::BadGcSkipFlags);
                        }
                        // Honest Yjs writers emit Skip for clock ranges the update
                        // does not carry (mergeUpdates gaps, pendingStructs in
                        // encodeStateAsUpdate). Step over it, report no block, and
                        // record the range in `skipped`: those clocks are absent
                        // here, and the room gate refuses an update whose gaps the
                        // server does not hold.
                        let len = check_block_len(clock, cursor.read_var_u32()?)?;
                        skipped.push(clock as u32..(clock + u64::from(len)) as u32);
                        clock += u64::from(len);
                    }
                    BLOCK_DELETED | BLOCK_STRING | BLOCK_FORMAT | BLOCK_TYPE | BLOCK_ANY => {
                        let has_origin = info & HAS_ORIGIN != 0;
                        let has_right = info & HAS_RIGHT_ORIGIN != 0;
                        let origin = if has_origin {
                            Some(cursor.read_id()?)
                        } else {
                            None
                        };
                        let right_origin = if has_right {
                            Some(cursor.read_id()?)
                        } else {
                            None
                        };
                        let (parent, parent_sub) = if !has_origin && !has_right {
                            let parent_info = cursor.read_var_u32()?;
                            let parent = match parent_info {
                                1 => WireParent::Root(cursor.read_string()?),
                                0 => WireParent::Id(cursor.read_id()?),
                                _ => return Err(WireError::BadParentInfo),
                            };
                            let parent_sub = if info & HAS_PARENT_SUB != 0 {
                                Some(cursor.read_string()?)
                            } else {
                                None
                            };
                            (parent, parent_sub)
                        } else {
                            (WireParent::Inherited, None)
                        };
                        let (content, len) = read_content(&mut cursor, ref_number)?;
                        let len = check_block_len(clock, len)?;
                        blocks.push(WireBlock {
                            id: Wid::new(client, clock as u32),
                            len,
                            kind: WireBlockKind::Item(WireItem {
                                origin,
                                right_origin,
                                parent,
                                parent_sub,
                                content,
                            }),
                        });
                        clock += u64::from(len);
                    }
                    _ => return Err(WireError::UnsupportedContent),
                }
            }
            // With no blocks the per-block clock check never runs, so bound the written
            // start clock itself: yrs counts offsets in `i32` against it.
            if blocks.is_empty() && u64::from(start_clock) > I32_MAX {
                return Err(WireError::ClockOverflow);
            }
            // A one-block client would otherwise retain a four-block allocation.
            blocks.shrink_to_fit();
            skipped.shrink_to_fit();
            block_index.insert(client, clients.len());
            clients.push(WireClient {
                client,
                start_clock,
                blocks,
                skipped,
            });
        }
        clients.shrink_to_fit();
        block_index.shrink_to_fit();
        let delete_set = read_delete_set(&mut cursor)?;
        if cursor.pos != cursor.buf.len() {
            return Err(WireError::TrailingBytes);
        }
        let mut delete_index: HashMap<u64, usize> = HashMap::new();
        for (index, entry) in delete_set.iter().enumerate() {
            delete_index.insert(entry.client, index);
        }
        delete_index.shrink_to_fit();
        Ok(Self {
            clients,
            delete_set,
            block_index,
            delete_index,
            bytes: bytes.to_vec(),
        })
    }
}

fn read_delete_set(cursor: &mut Cursor<'_>) -> Result<Vec<WireDeleteClient>, WireError> {
    let num_clients = cursor.read_var_u64()?;
    let mut seen: HashSet<u64> = HashSet::new();
    let mut out = Vec::new();
    for _ in 0..num_clients {
        let client = cursor.read_client()?;
        if !seen.insert(client) {
            return Err(WireError::DuplicateClient);
        }
        let num_ranges = cursor.read_var_u64()?;
        let mut ranges: Vec<Range<u32>> = Vec::new();
        for _ in 0..num_ranges {
            let start = cursor.read_var_u32()?;
            let len = cursor.read_var_u32()?;
            if len == 0 {
                return Err(WireError::EmptyDeleteRange);
            }
            let end = u64::from(start) + u64::from(len);
            if end > I32_MAX {
                return Err(WireError::ClockOverflow);
            }
            // Ranges arrive sorted and merged from honest writers. Adjacent ranges merge
            // here; an overlap or a step back means the bytes are not that writer's.
            match ranges.last_mut() {
                Some(last) if u64::from(start) == u64::from(last.end) => {
                    last.end = end as u32;
                }
                Some(last) if u64::from(start) < u64::from(last.end) => {
                    return Err(WireError::OverlappingDeleteRange);
                }
                _ => ranges.push(start..end as u32),
            }
        }
        out.push(WireDeleteClient { client, ranges });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{WireContent, WireUpdate};

    #[test]
    fn an_any_block_gives_back_the_bytes_of_its_values() {
        // One client and one block of two values in root `r`: the integer 1 and the text "a".
        let update = [1, 1, 5, 0, 8, 1, 1, b'r', 2, 125, 1, 119, 1, b'a', 0];
        let wire = WireUpdate::decode(&update).ok();
        let found = wire.as_ref().and_then(|wire| {
            let item = wire.iter_blocks().next()?.item()?;
            match &item.content {
                WireContent::Any(values) => wire.any_bytes(values),
                _ => None,
            }
        });
        assert_eq!(found, Some(&[125, 1, 119, 1, b'a'][..]));
    }
}
