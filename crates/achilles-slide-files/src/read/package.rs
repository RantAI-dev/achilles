//! The parts of the package and what they link to. A relationship that leads outside the package
//! is never opened, and one that leads at nothing reads as no relationship.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_office::OfficeError;
use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::{Relationship, Target};

use super::xml::{self, Xml};

/// The longest address a link takes, by the URL rule of Docs.
const MAX_ADDRESS: usize = 2_048;

/// Where a relationship leads, worked out once: a file can name one in every run of its text.
enum Lead {
    Part(PartName),
    Address(Arc<str>),
    Nowhere,
}

/// The relationships of one part.
pub(crate) struct Rels {
    /// In file order.
    list: Vec<(Relationship, Lead)>,
    by_id: HashMap<String, usize>,
}

impl Rels {
    pub(crate) fn of(package: &PackageReader, part: &PartName) -> Result<Self, OfficeError> {
        let list = package.relationships(Some(part))?.into_iter();
        let list = list.map(|relationship| {
            let lead = match relationship.target() {
                Ok(Target::Part(name)) if package.contains(&name) => Lead::Part(name),
                Ok(Target::External(to)) if to.len() <= MAX_ADDRESS => Lead::Address(to.into()),
                _ => Lead::Nowhere,
            };
            (relationship, lead)
        });
        let list: Vec<_> = list.collect();
        let ids = list.iter().enumerate();
        let by_id = ids.map(|(at, (r, _))| (r.id().to_owned(), at)).collect();
        Ok(Self { list, by_id })
    }

    fn lead(&self, id: &str) -> Option<&Lead> {
        let at = *self.by_id.get(id)?;
        self.list.get(at).map(|(_, lead)| lead)
    }

    /// The part that the relationship `id` leads to.
    pub(crate) fn part(&self, id: &str) -> Option<PartName> {
        match self.lead(id)? {
            Lead::Part(name) => Some(name.clone()),
            _ => None,
        }
    }

    /// The address outside the package that the relationship `id` names.
    pub(crate) fn address(&self, id: &str) -> Option<Arc<str>> {
        match self.lead(id)? {
            Lead::Address(to) => Some(to.clone()),
            _ => None,
        }
    }

    fn parts<'a>(
        &'a self,
        wanted: impl Fn(&Relationship) -> bool + 'a,
    ) -> impl Iterator<Item = PartName> + 'a {
        let found = self.list.iter().filter(move |(r, _)| wanted(r));
        found.filter_map(|(_, lead)| match lead {
            Lead::Part(name) => Some(name.clone()),
            _ => None,
        })
    }

    /// The first part that a relationship of this kind leads to.
    pub(crate) fn first(&self, kind: &str) -> Option<PartName> {
        self.parts(|r| r.is_kind(kind)).next()
    }

    /// The parts whose relationship type ends in `/kind`, whatever its namespace.
    pub(crate) fn ending<'a>(&'a self, kind: &'a str) -> impl Iterator<Item = PartName> + 'a {
        self.parts(move |r| r.type_uri().rsplit('/').next() == Some(kind))
    }
}

pub(crate) fn part_xml(package: &PackageReader, part: &PartName) -> Result<Xml, OfficeError> {
    xml::parse(package.part(part)?)
}
