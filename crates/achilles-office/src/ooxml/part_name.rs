//! Part names. They compare without ASCII case and after percent-decoding (ECMA-376 part 2),
//! and a relationship target is resolved against them without ever leaving the package.

use std::cmp::Ordering;
use std::hash::{Hash, Hasher};

use crate::error::OfficeError;

/// The name of one part in its decoded form, with the leading slash: `/ppt/slides/a.xml`.
#[derive(Clone, Debug)]
pub struct PartName(String);

impl PartName {
    /// Reads a part name, a ZIP entry name or a content type override. The leading slash is
    /// optional. An empty, `.` or `..` segment is refused.
    pub fn new(text: &str) -> Result<Self, OfficeError> {
        let decoded = percent_decode(text)?;
        let path = decoded.strip_prefix('/').unwrap_or(&decoded);
        if path
            .split('/')
            .any(|segment| matches!(segment, "" | "." | ".."))
        {
            return Err(OfficeError::Invalid);
        }
        Ok(Self(format!("/{path}")))
    }

    /// Resolves the target of an internal relationship of `source`, the package itself when
    /// `None`. A target that climbs above the root, names a scheme or a host, or spells a
    /// separator another way is refused.
    pub fn resolve(source: Option<&Self>, target: &str) -> Result<Self, OfficeError> {
        let path = target.split(['#', '?']).next().unwrap_or_default();
        if path.is_empty() {
            return source.cloned().ok_or(OfficeError::Invalid);
        }
        let first = path.split('/').next().unwrap_or_default();
        if first.contains(':') || path.starts_with("//") {
            return Err(OfficeError::Invalid);
        }
        let decoded = percent_decode(path)?;
        let (mut segments, relative) = match decoded.strip_prefix('/') {
            Some(absolute) => (Vec::new(), absolute),
            None => (source.map_or_else(Vec::new, Self::folders), &*decoded),
        };
        for segment in relative.split('/') {
            match segment {
                "" => return Err(OfficeError::Invalid),
                "." => {}
                ".." => {
                    segments.pop().ok_or(OfficeError::Invalid)?;
                }
                other => segments.push(other),
            }
        }
        if segments.is_empty() {
            return Err(OfficeError::Invalid);
        }
        Ok(Self(format!("/{}", segments.join("/"))))
    }

    /// The name with its leading slash.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The name as a ZIP entry, without the leading slash.
    #[must_use]
    pub fn zip_name(&self) -> &str {
        self.0.strip_prefix('/').unwrap_or(&self.0)
    }

    /// What follows the last dot of the last segment.
    #[must_use]
    pub fn extension(&self) -> Option<&str> {
        let file = self.0.rsplit('/').next()?;
        file.rsplit_once('.').map(|(_, extension)| extension)
    }

    /// The segments before the last one.
    pub(super) fn folders(&self) -> Vec<&str> {
        let mut segments: Vec<&str> = self.zip_name().split('/').collect();
        segments.pop();
        segments
    }

    /// The part that holds the relationships of `source`.
    pub(super) fn relationships_of(source: Option<&Self>) -> Self {
        let Some(source) = source else {
            return Self("/_rels/.rels".to_owned());
        };
        let (folder, file) = source.0.rsplit_once('/').unwrap_or(("", &source.0));
        Self(format!("{folder}/_rels/{file}.rels"))
    }

    fn folded(&self) -> impl Iterator<Item = u8> + '_ {
        self.0.bytes().map(|byte| byte.to_ascii_lowercase())
    }
}

impl PartialEq for PartName {
    fn eq(&self, other: &Self) -> bool {
        self.0.eq_ignore_ascii_case(&other.0)
    }
}

impl Eq for PartName {}

impl Ord for PartName {
    fn cmp(&self, other: &Self) -> Ordering {
        self.folded().cmp(other.folded())
    }
}

impl PartialOrd for PartName {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Hash for PartName {
    fn hash<H: Hasher>(&self, state: &mut H) {
        for byte in self.folded() {
            state.write_u8(byte);
        }
    }
}

/// Decodes `%XX` once. A `%` that starts no escape stays. An escaped separator or NUL, a
/// literal backslash or NUL, and bytes that are not UTF-8 are refused.
fn percent_decode(text: &str) -> Result<String, OfficeError> {
    if text.contains(['\\', '\0']) {
        return Err(OfficeError::Invalid);
    }
    let mut decoded = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        let digit = |at: usize| after.get(at).and_then(|hex| char::from(*hex).to_digit(16));
        match (byte, digit(0), digit(1)) {
            (b'%', Some(high), Some(low)) => {
                let value = u8::try_from(high * 16 + low).map_err(|_| OfficeError::Invalid)?;
                if matches!(value, 0 | b'/' | b'\\') {
                    return Err(OfficeError::Invalid);
                }
                decoded.push(value);
                rest = after.get(2..).unwrap_or_default();
            }
            _ => {
                decoded.push(byte);
                rest = after;
            }
        }
    }
    String::from_utf8(decoded).map_err(|_| OfficeError::Invalid)
}
