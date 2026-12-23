//! A reader of the encoded `Any` values of one update block, one head at a time. It builds no tree:
//! a caller asks for the shape its place allows and refuses at the first head that does not fit.

/// What the next value is. A head of a list or a map carries its count; the items follow.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Head<'a> {
    Bool(bool),
    Number(f64),
    Text(&'a str),
    Array(u64),
    Map(u64),
    /// Null, undefined, a buffer or a `BigInt`: no place takes one.
    Other,
}

/// `None` from a method means the bytes end early; the wire decoder already refused that.
#[derive(Debug)]
pub struct ValueReader<'a> {
    bytes: &'a [u8],
}

impl<'a> ValueReader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes }
    }

    pub fn head(&mut self) -> Option<Head<'a>> {
        Some(match self.byte()? {
            125 => Head::Number(self.integer()?),
            124 => Head::Number(f64::from(f32::from_be_bytes(self.array()?))),
            123 => Head::Number(f64::from_be_bytes(self.array()?)),
            121 => Head::Bool(false),
            120 => Head::Bool(true),
            119 => Head::Text(self.text()?),
            118 => Head::Map(self.count()?),
            117 => Head::Array(self.count()?),
            _ => Head::Other,
        })
    }

    /// The bytes not read yet.
    pub fn rest(&self) -> &'a [u8] {
        self.bytes
    }

    /// A string without its head: the key of a map entry.
    pub fn text(&mut self) -> Option<&'a str> {
        let len = usize::try_from(self.count()?).ok()?;
        std::str::from_utf8(self.take(len)?).ok()
    }

    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(len)?;
        self.bytes = rest;
        Some(head)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1)?.first().copied()
    }

    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.take(N)?.try_into().ok()
    }

    fn count(&mut self) -> Option<u64> {
        let first = self.byte()?;
        self.rest_of(u64::from(first & 0x7f), first, 7)
    }

    /// The lib0 signed varint: bit 6 of the first byte is the sign.
    fn integer(&mut self) -> Option<f64> {
        let first = self.byte()?;
        let magnitude = self.rest_of(u64::from(first & 0x3f), first, 6)? as f64;
        Some(if first & 0x40 != 0 {
            -magnitude
        } else {
            magnitude
        })
    }

    fn rest_of(&mut self, mut value: u64, mut last: u8, mut shift: u32) -> Option<u64> {
        while last & 0x80 != 0 {
            last = self.byte()?;
            value |= u64::from(last & 0x7f).checked_shl(shift)?;
            shift += 7;
        }
        Some(value)
    }
}
