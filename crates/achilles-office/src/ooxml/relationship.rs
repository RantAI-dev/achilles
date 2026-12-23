//! Relationships: the typed links from the package or one of its parts to another part or to
//! something outside.

use crate::error::OfficeError;
use crate::ooxml::part_name::PartName;

const TRANSITIONAL_KINDS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const STRICT_KINDS: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships/";

/// The transitional type URI of a kind such as `officeDocument`, `slide` or `image`.
#[must_use]
pub fn kind(name: &str) -> String {
    format!("{TRANSITIONAL_KINDS}{name}")
}

/// Where a relationship leads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A part of this package, which may still be missing from it.
    Part(PartName),
    /// Something outside the package, as written. It is never opened here.
    External(String),
}

/// One relationship as written in a `.rels` part.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Relationship {
    pub(super) source: Option<PartName>,
    pub(super) id: String,
    pub(super) kind: String,
    pub(super) target: String,
    pub(super) external: bool,
}

impl Relationship {
    /// The id that the source part refers to it by.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The type URI.
    #[must_use]
    pub fn type_uri(&self) -> &str {
        &self.kind
    }

    /// Whether the type is `name` of the office relationships, transitional or strict.
    #[must_use]
    pub fn is_kind(&self, name: &str) -> bool {
        [TRANSITIONAL_KINDS, STRICT_KINDS]
            .iter()
            .any(|base| self.kind.strip_prefix(base) == Some(name))
    }

    /// Resolves the target. It is resolved when asked for, so that one bad relationship does
    /// not lose the others.
    pub fn target(&self) -> Result<Target, OfficeError> {
        if self.external {
            return Ok(Target::External(self.target.clone()));
        }
        PartName::resolve(self.source.as_ref(), &self.target).map(Target::Part)
    }
}
