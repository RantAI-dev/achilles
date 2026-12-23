//! The parts of the package and what they link to. A relationship that leads outside the package
//! is never opened, and one that leads at nothing reads as no relationship.

use achilles_office::OfficeError;
use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::{Relationship, Target};

use super::xml::{self, Xml};

/// The relationships of one part.
pub(crate) struct Rels<'p> {
    package: &'p PackageReader,
    list: Vec<Relationship>,
}

impl<'p> Rels<'p> {
    pub(crate) fn of(package: &'p PackageReader, part: &PartName) -> Result<Self, OfficeError> {
        let list = package.relationships(Some(part))?;
        Ok(Self { package, list })
    }

    fn get(&self, id: &str) -> Option<&Relationship> {
        self.list
            .iter()
            .find(|relationship| relationship.id() == id)
    }

    fn inside(&self, relationship: &Relationship) -> Option<PartName> {
        match relationship.target() {
            Ok(Target::Part(name)) if self.package.contains(&name) => Some(name),
            _ => None,
        }
    }

    /// The part that the relationship `id` leads to.
    pub(crate) fn part(&self, id: &str) -> Option<PartName> {
        self.inside(self.get(id)?)
    }

    /// The address outside the package that the relationship `id` names.
    pub(crate) fn address(&self, id: &str) -> Option<String> {
        match self.get(id)?.target() {
            Ok(Target::External(address)) => Some(address),
            _ => None,
        }
    }

    /// The first part that a relationship of this kind leads to.
    pub(crate) fn first(&self, kind: &str) -> Option<PartName> {
        let of_kind = self.list.iter().filter(|r| r.is_kind(kind));
        of_kind.into_iter().find_map(|r| self.inside(r))
    }

    /// The parts whose relationship type ends in `/kind`, whatever its namespace.
    pub(crate) fn ending<'a>(&'a self, kind: &'a str) -> impl Iterator<Item = PartName> + 'a {
        let of_kind = self
            .list
            .iter()
            .filter(move |relationship| relationship.type_uri().rsplit('/').next() == Some(kind));
        of_kind.filter_map(|relationship| self.inside(relationship))
    }
}

pub(crate) fn part_xml(package: &PackageReader, part: &PartName) -> Result<Xml, OfficeError> {
    xml::parse(package.part(part)?)
}
