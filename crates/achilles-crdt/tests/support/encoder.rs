//! A small test-only v1 update encoder (W4-3). Hostile updates are built with this,
//! never hand-pasted hex, so each case states the shape it means. Included by path from the
//! achilles-crdt and achilles-docs test crates; it is not part of any release build.

/// Writes one lib0 varuint.
pub fn write_var_u64(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0b1000_0000 {
        out.push(((value & 0b0111_1111) as u8) | 0b1000_0000);
        value >>= 7;
    }
    out.push(value as u8);
}

/// Writes one lib0 signed varint, as yrs writes `Any` integers.
pub fn write_var_i64(out: &mut Vec<u8>, value: i64) {
    let negative = value < 0;
    let mut rest = value.unsigned_abs();
    let first = (rest as u8 & 0b0011_1111)
        | if rest > 0b0011_1111 { 0b1000_0000 } else { 0 }
        | if negative { 0b0100_0000 } else { 0 };
    out.push(first);
    rest >>= 6;
    while rest > 0 {
        out.push(if rest > 0b0111_1111 {
            (rest as u8 & 0b0111_1111) | 0b1000_0000
        } else {
            rest as u8
        });
        rest >>= 7;
    }
}

pub fn write_string(out: &mut Vec<u8>, text: &str) {
    write_var_u64(out, text.len() as u64);
    out.extend_from_slice(text.as_bytes());
}

pub fn write_buf(out: &mut Vec<u8>, bytes: &[u8]) {
    write_var_u64(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

pub fn write_id(out: &mut Vec<u8>, client: u64, clock: u32) {
    write_var_u64(out, client);
    write_var_u64(out, u64::from(clock));
}

/// One `Any` value to encode. `Buffer` carries its bytes; the decoder skips them.
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
#[derive(Debug, Clone, PartialEq)]
pub enum AnySpec {
    Null,
    Undefined,
    Bool(bool),
    Int(i64),
    BigInt(i64),
    Float32(f32),
    Float64(f64),
    Text(String),
    Buffer(Vec<u8>),
    Array(Vec<AnySpec>),
    Map(Vec<(String, AnySpec)>),
}

pub fn encode_any(out: &mut Vec<u8>, value: &AnySpec) {
    match value {
        AnySpec::Undefined => out.push(127),
        AnySpec::Null => out.push(126),
        AnySpec::Int(int) => {
            out.push(125);
            write_var_i64(out, *int);
        }
        AnySpec::Float32(float) => {
            out.push(124);
            out.extend_from_slice(&float.to_be_bytes());
        }
        AnySpec::Float64(float) => {
            out.push(123);
            out.extend_from_slice(&float.to_be_bytes());
        }
        AnySpec::BigInt(int) => {
            out.push(122);
            out.extend_from_slice(&int.to_be_bytes());
        }
        AnySpec::Bool(flag) => out.push(if *flag { 120 } else { 121 }),
        AnySpec::Text(text) => {
            out.push(119);
            write_string(out, text);
        }
        AnySpec::Buffer(bytes) => {
            out.push(116);
            write_buf(out, bytes);
        }
        AnySpec::Array(items) => {
            out.push(117);
            write_var_u64(out, items.len() as u64);
            for item in items {
                encode_any(out, item);
            }
        }
        AnySpec::Map(entries) => {
            out.push(118);
            write_var_u64(out, entries.len() as u64);
            for (key, item) in entries {
                write_string(out, key);
                encode_any(out, item);
            }
        }
    }
}

/// The bytes of one `Any` array nested `depth` deep around a null, built iteratively so
/// the test itself does not recurse.
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
pub fn deep_any_bytes(depth: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(depth.saturating_mul(2).saturating_add(1));
    for _ in 0..depth {
        out.push(117);
        out.push(1);
    }
    out.push(126);
    out
}

/// Item content to encode, by wire ref number.
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
#[derive(Debug, Clone, PartialEq)]
pub enum ContentSpec {
    Deleted(u32),
    Text(String),
    Format {
        key: String,
        value_json: String,
    },
    Any(Vec<AnySpec>),
    /// Pre-encoded `Any` values with their count, for shapes `AnySpec` cannot nest safely.
    AnyRaw {
        count: u64,
        bytes: Vec<u8>,
    },
    TypeXmlElement(String),
    TypeXmlText,
    TypeOther(u8),
    Json(Vec<String>),
    Binary(Vec<u8>),
    Embed(String),
    Doc,
    Move,
    RawRef(u8),
}

impl ContentSpec {
    pub fn ref_number(&self) -> u8 {
        match self {
            ContentSpec::Deleted(_) => 1,
            ContentSpec::Json(_) => 2,
            ContentSpec::Binary(_) => 3,
            ContentSpec::Text(_) => 4,
            ContentSpec::Embed(_) => 5,
            ContentSpec::Format { .. } => 6,
            ContentSpec::TypeXmlElement(_)
            | ContentSpec::TypeXmlText
            | ContentSpec::TypeOther(_) => 7,
            ContentSpec::Any(_) | ContentSpec::AnyRaw { .. } => 8,
            ContentSpec::Doc => 9,
            ContentSpec::Move => 11,
            ContentSpec::RawRef(number) => *number,
        }
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn len(&self) -> u32 {
        match self {
            ContentSpec::Deleted(len) => *len,
            ContentSpec::Text(text) => text.encode_utf16().count() as u32,
            ContentSpec::Json(values) => values.len() as u32,
            ContentSpec::Any(values) => values.len() as u32,
            ContentSpec::AnyRaw { count, .. } => *count as u32,
            _ => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParentSpec {
    Root(String),
    Id(u64, u32),
    /// No parent bytes: only valid when an origin is present, as the writers emit it.
    Inherited,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BlockSpec {
    pub origin: Option<(u64, u32)>,
    pub right_origin: Option<(u64, u32)>,
    pub parent: ParentSpec,
    pub parent_sub: Option<String>,
    pub content: ContentSpec,
    /// Extra info bits OR-ed in, for hostile flag tests.
    pub info_extra: u8,
    /// Replaces the 0/1 parent-info varuint when the parent bytes are written.
    pub parent_info_override: Option<u32>,
}

impl BlockSpec {
    pub fn root(content: ContentSpec, root: &str) -> Self {
        Self {
            origin: None,
            right_origin: None,
            parent: ParentSpec::Root(root.to_owned()),
            parent_sub: None,
            content,
            info_extra: 0,
            parent_info_override: None,
        }
    }

    pub fn child(parent: (u64, u32), content: ContentSpec) -> Self {
        Self {
            origin: None,
            right_origin: None,
            parent: ParentSpec::Id(parent.0, parent.1),
            parent_sub: None,
            content,
            info_extra: 0,
            parent_info_override: None,
        }
    }

    pub fn inherited(origin: (u64, u32), content: ContentSpec) -> Self {
        Self {
            origin: Some(origin),
            right_origin: None,
            parent: ParentSpec::Inherited,
            parent_sub: None,
            content,
            info_extra: 0,
            parent_info_override: None,
        }
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn with_right_origin(mut self, right_origin: (u64, u32)) -> Self {
        self.right_origin = Some(right_origin);
        self
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn with_parent_sub(mut self, key: &str) -> Self {
        self.parent_sub = Some(key.to_owned());
        self
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn with_info_extra(mut self, extra: u8) -> Self {
        self.info_extra |= extra;
        self
    }
}

#[derive(Debug, Clone, PartialEq)]
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
pub enum RawBlock {
    Gc { len: u32, info_extra: u8 },
    Skip { len: u32, info_extra: u8 },
    Item(BlockSpec),
}

impl RawBlock {
    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn gc(len: u32) -> Self {
        RawBlock::Gc { len, info_extra: 0 }
    }

    pub fn item(spec: BlockSpec) -> Self {
        RawBlock::Item(spec)
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn len(&self) -> u32 {
        match self {
            RawBlock::Gc { len, .. } | RawBlock::Skip { len, .. } => *len,
            RawBlock::Item(spec) => spec.content.len(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClientSpec {
    pub client: u64,
    pub start_clock: u32,
    pub blocks: Vec<RawBlock>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct UpdateSpec {
    pub clients: Vec<ClientSpec>,
    /// `(client, [(clock, len)])` in wire order.
    pub deletes: Vec<(u64, Vec<(u32, u32)>)>,
}

impl UpdateSpec {
    pub fn one_client(client: u64, start_clock: u32, blocks: Vec<RawBlock>) -> Self {
        Self {
            clients: vec![ClientSpec {
                client,
                start_clock,
                blocks,
            }],
            deletes: Vec::new(),
        }
    }

    #[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
    pub fn with_deletes(mut self, deletes: Vec<(u64, Vec<(u32, u32)>)>) -> Self {
        self.deletes = deletes;
        self
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        write_var_u64(&mut out, self.clients.len() as u64);
        for entry in &self.clients {
            write_var_u64(&mut out, entry.blocks.len() as u64);
            write_var_u64(&mut out, entry.client);
            write_var_u64(&mut out, u64::from(entry.start_clock));
            for block in &entry.blocks {
                encode_block(&mut out, block);
            }
        }
        write_var_u64(&mut out, self.deletes.len() as u64);
        for (client, ranges) in &self.deletes {
            write_var_u64(&mut out, *client);
            write_var_u64(&mut out, ranges.len() as u64);
            for (clock, len) in ranges {
                write_var_u64(&mut out, u64::from(*clock));
                write_var_u64(&mut out, u64::from(*len));
            }
        }
        out
    }
}

fn encode_block(out: &mut Vec<u8>, block: &RawBlock) {
    match block {
        RawBlock::Gc { len, info_extra } => {
            out.push(*info_extra);
            write_var_u64(out, u64::from(*len));
        }
        RawBlock::Skip { len, info_extra } => {
            out.push(10 | *info_extra);
            write_var_u64(out, u64::from(*len));
        }
        RawBlock::Item(spec) => {
            let mut info = spec.content.ref_number();
            if spec.origin.is_some() {
                info |= 0b1000_0000;
            }
            if spec.right_origin.is_some() {
                info |= 0b0100_0000;
            }
            if spec.parent_sub.is_some() {
                info |= 0b0010_0000;
            }
            info |= spec.info_extra;
            out.push(info);
            if let Some((client, clock)) = spec.origin {
                write_id(out, client, clock);
            }
            if let Some((client, clock)) = spec.right_origin {
                write_id(out, client, clock);
            }
            let cant_copy = spec.origin.is_none() && spec.right_origin.is_none();
            if cant_copy {
                if let Some(override_value) = spec.parent_info_override {
                    write_var_u64(out, u64::from(override_value));
                }
                match &spec.parent {
                    ParentSpec::Root(name) => {
                        if spec.parent_info_override.is_none() {
                            write_var_u64(out, 1);
                        }
                        write_string(out, name);
                    }
                    ParentSpec::Id(client, clock) => {
                        if spec.parent_info_override.is_none() {
                            write_var_u64(out, 0);
                        }
                        write_id(out, *client, *clock);
                    }
                    ParentSpec::Inherited => {
                        if spec.parent_info_override.is_none() {
                            write_var_u64(out, 0);
                        }
                        write_id(out, 0, 0);
                    }
                }
                if let Some(key) = &spec.parent_sub {
                    write_string(out, key);
                }
            }
            encode_content(out, &spec.content);
        }
    }
}

fn encode_content(out: &mut Vec<u8>, content: &ContentSpec) {
    match content {
        ContentSpec::Deleted(len) => write_var_u64(out, u64::from(*len)),
        ContentSpec::Text(text) => write_string(out, text),
        ContentSpec::Format { key, value_json } => {
            write_string(out, key);
            write_string(out, value_json);
        }
        ContentSpec::Any(values) => {
            write_var_u64(out, values.len() as u64);
            for value in values {
                encode_any(out, value);
            }
        }
        ContentSpec::AnyRaw { count, bytes } => {
            write_var_u64(out, *count);
            out.extend_from_slice(bytes);
        }
        ContentSpec::TypeXmlElement(name) => {
            out.push(3);
            write_string(out, name);
        }
        ContentSpec::TypeXmlText => out.push(6),
        ContentSpec::TypeOther(tag) => out.push(*tag),
        ContentSpec::Json(values) => {
            write_var_u64(out, values.len() as u64);
            for value in values {
                write_string(out, value);
            }
        }
        ContentSpec::Binary(bytes) => write_buf(out, bytes),
        ContentSpec::Embed(json) => write_string(out, json),
        ContentSpec::Doc => encode_any(out, &AnySpec::Map(Vec::new())),
        ContentSpec::Move | ContentSpec::RawRef(_) => {}
    }
}

/// `depth` elements nested by explicit parents, the outermost at clock 0 of `client`.
/// Deleted in the same update when `top_deleted` holds.
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
pub fn nested_elements(client: u64, depth: usize, top_deleted: bool) -> UpdateSpec {
    let mut blocks = Vec::with_capacity(depth);
    for level in 0..depth {
        let content = ContentSpec::TypeXmlElement("blockquote".to_owned());
        let spec = if level == 0 {
            BlockSpec::root(content, "default")
        } else {
            BlockSpec::child((client, (level - 1) as u32), content)
        };
        blocks.push(RawBlock::item(spec));
    }
    let mut update = UpdateSpec::one_client(client, 0, blocks);
    if top_deleted && depth > 0 {
        update.deletes = vec![(client, vec![(0, 1)])];
    }
    update
}

/// `depth` elements nested through origins: each level holds a one-char text, and the
/// next element arrives with its origin in that text, so its parent is inherited.
#[allow(dead_code, reason = "shared encoder: each test crate uses a subset")]
pub fn nested_via_origins(client: u64, depth: usize, first_deleted: bool) -> UpdateSpec {
    let mut blocks = Vec::new();
    let mut clock: u32 = 0;
    let mut previous_text: Option<(u64, u32)> = None;
    for _ in 0..depth {
        let element_clock = clock;
        let content = ContentSpec::TypeXmlElement("blockquote".to_owned());
        let spec = match previous_text {
            None => BlockSpec::root(content, "default"),
            Some(origin) => BlockSpec::inherited(origin, content),
        };
        blocks.push(RawBlock::item(spec));
        clock += 1;
        let text_spec = BlockSpec::child((client, element_clock), ContentSpec::Text("x".into()));
        blocks.push(RawBlock::item(text_spec));
        previous_text = Some((client, clock));
        clock += 1;
    }
    let mut update = UpdateSpec::one_client(client, 0, blocks);
    if first_deleted && depth > 0 {
        update.deletes = vec![(client, vec![(0, 1)])];
    }
    update
}
