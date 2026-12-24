//! An XLSX file cut down to what the reader needs, before the reader sees it. The `ironcalc`
//! importer was written for files of its user: it follows any number a file gives, and it looks
//! for parts under fixed names. So the parts the relationships lead to go in under those names,
//! each checked, and what could make the importer allocate, loop or recurse without bound is taken
//! out of them or refused.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::{Relationship, Target, kind};
use achilles_office::{CheckedPackage, OfficeError, OfficeFormat, SafeEntry, StoredPackage};
use achilles_sheet_codec::limits::MAX_ORDER;
use quick_xml::escape::escape;

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_kept::SheetKept;
use crate::xlsx_lookups::Lookups;
use crate::xlsx_parts::{self, Name};
use crate::xlsx_sheet::Sheets;
use crate::xlsx_xml::bounded;

const CONTENT_TYPES: &str = "/[Content_Types].xml";
const WORKBOOK: &str = "xl/workbook.xml";
const WORKBOOK_RELS: &str = "xl/_rels/workbook.xml.rels";
const STYLES: &str = "xl/styles.xml";
const STRINGS: &str = "xl/sharedStrings.xml";
const THEME: &str = "xl/theme/theme1.xml";
const PACKAGE_RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
/// The content types of the main part of a workbook that holds no macros.
const WORKBOOK_TYPES: [&str; 2] = [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
];
pub(crate) struct Prepared {
    /// The package for the importer, its entries stored.
    pub(crate) package: Vec<u8>,
    /// Whether dates count from 1904.
    pub(crate) date1904: bool,
    /// What the formulas may look up, and what the importer's parsing asked of it.
    pub(crate) lookups: Lookups,
    /// What is kept of each sheet, in the order the importer has them.
    pub(crate) kept: Vec<SheetKept>,
    /// The bytes of the formula texts of the sheets.
    pub(crate) formula_bytes: usize,
    /// The defined names, each with the place of its sheet among those the importer has.
    pub(crate) names: Vec<Name>,
    /// The names left out before, by the same places.
    pub(crate) hidden: Vec<(Option<usize>, String)>,
}

/// The package as it came, read one part at a time.
struct Source<'a> {
    package: CheckedPackage<'a>,
    /// The entry of each part.
    entries: BTreeMap<PartName, String>,
    /// The content types and the relationships, and no other part.
    links: PackageReader,
}

impl<'a> Source<'a> {
    fn open(data: &'a [u8]) -> Result<Self, OfficeError> {
        let mut package = CheckedPackage::open(data, OfficeFormat::Xlsx.limits())?;
        let mut entries = BTreeMap::new();
        for entry in package.names().filter(|name| !name.ends_with('/')) {
            // Two entries for one part would leave open which one is read.
            if entries
                .insert(PartName::new(entry)?, entry.to_owned())
                .is_some()
            {
                return Err(OfficeError::Invalid);
            }
        }
        let types = PartName::new(CONTENT_TYPES)?;
        if !entries.contains_key(&types) {
            return Err(OfficeError::UnsupportedMediaType);
        }
        let mut linking = Vec::new();
        for (name, entry) in &entries {
            if *name == types || name.extension() == Some("rels") {
                let data = package.read(entry)?.ok_or(OfficeError::Invalid)?;
                linking.push(SafeEntry {
                    name: entry.clone(),
                    data,
                });
            }
        }
        Ok(Self {
            package,
            entries,
            links: PackageReader::new(linking)?,
        })
    }

    fn read(&mut self, part: &PartName) -> Result<Vec<u8>, OfficeError> {
        let entry = self.entries.get(part).ok_or(OfficeError::Invalid)?;
        self.package.read(entry)?.ok_or(OfficeError::Invalid)
    }

    /// The part of the workbook, for a file that is one and holds no macros.
    fn workbook(&self) -> Result<PartName, OfficeError> {
        for part in self.entries.keys() {
            let type_of = self.links.content_type(part).unwrap_or_default();
            if type_of == "application/vnd.ms-office.vbaProject" || type_of.contains("macrosheet") {
                return Err(OfficeError::UnsupportedMediaType);
            }
        }
        for source in std::iter::once(None).chain(self.entries.keys().map(Some)) {
            let holds_code = self.links.relationships(source)?.iter().any(|one| {
                let kind = one.type_uri().rsplit('/').next().unwrap_or_default();
                matches!(kind, "vbaProject" | "xlMacrosheet" | "xlIntlMacrosheet")
            });
            if holds_code {
                return Err(OfficeError::UnsupportedMediaType);
            }
        }
        let mut main = None;
        for relationship in self.links.relationships(None)? {
            if !relationship.is_kind("officeDocument") {
                continue;
            }
            let part = part_of(&relationship)?;
            if main.as_ref().is_some_and(|main| *main != part) {
                return Err(OfficeError::Invalid);
            }
            main = Some(part);
        }
        // Another kind of package, or another office file under the name of a workbook.
        let main = main.ok_or(OfficeError::UnsupportedMediaType)?;
        let type_of = self.links.content_type(&main);
        if !type_of.is_some_and(|one| WORKBOOK_TYPES.contains(&one)) {
            return Err(OfficeError::UnsupportedMediaType);
        }
        Ok(main)
    }

    /// Counts the parts no sheet document holds, by their content type.
    fn count_parts(&self, dropped: &mut LeftOut) -> Result<(), OfficeError> {
        // A picture of the file itself, which the package names, is no part of a sheet.
        let previews: Vec<PartName> = self
            .links
            .relationships(None)?
            .iter()
            .filter(|one| one.type_uri().ends_with("/metadata/thumbnail"))
            .filter_map(|one| part_of(one).ok())
            .collect();
        for part in self.entries.keys().filter(|part| !previews.contains(part)) {
            let type_of = self.links.content_type(part).unwrap_or_default();
            let of = |end: &str| type_of.ends_with(end);
            let feature = if type_of.starts_with("image/") {
                "images"
            } else if of("drawingml.chart+xml") || of("ms-office.chartex+xml") {
                "charts"
            } else if of("spreadsheetml.pivotTable+xml") {
                "pivotTables"
            } else if of("spreadsheetml.externalLink+xml") {
                "externalLinks"
            } else if of("spreadsheetml.table+xml") {
                "tables"
            } else {
                continue;
            };
            dropped.add(feature, 1);
        }
        Ok(())
    }
}

/// The part a relationship leads to; one that leads out of the package is refused.
fn part_of(relationship: &Relationship) -> Result<PartName, OfficeError> {
    match relationship.target()? {
        Target::Part(part) => Ok(part),
        Target::External(_) => Err(OfficeError::Invalid),
    }
}

pub(crate) fn prepare(data: &[u8], dropped: &mut LeftOut) -> Result<Prepared, OfficeError> {
    let mut source = Source::open(data)?;
    let main = source.workbook()?;
    source.count_parts(dropped)?;
    let mut out = Writing::default();

    let mut book = xlsx_parts::workbook(&source.read(&main)?, dropped)?;
    out.package.add(WORKBOOK, &book.xml)?;

    let mut tabs = Vec::new();
    let mut passed = Vec::new();
    let mut listed = Vec::new();
    let (mut styles, mut strings, mut theme) = (None, None, None);
    for relationship in source.links.relationships(Some(&main))? {
        if relationship.is_kind("worksheet") {
            tabs.push((relationship.id().to_owned(), part_of(&relationship)?));
        } else if relationship.is_kind("styles") {
            styles = Some(part_of(&relationship)?);
        } else if relationship.is_kind("sharedStrings") {
            strings = Some(part_of(&relationship)?);
        } else if relationship.is_kind("theme") {
            theme = Some(part_of(&relationship)?);
        } else if relationship.is_kind("chartsheet") || relationship.is_kind("dialogsheet") {
            passed.push(relationship.id().to_owned());
        }
    }

    // Read first: a cell names a string by its place.
    let strings = match strings {
        Some(part) => {
            let (xml, count) = xlsx_parts::strings(&source.read(&part)?, dropped)?;
            out.package.add(STRINGS, &xml)?;
            count
        }
        None => 0,
    };

    within(tabs.len(), MAX_ORDER)?;
    // The importer needs a relationship for every tab.
    let related =
        |id: &str| tabs.iter().any(|(one, _)| one == id) || passed.iter().any(|one| one == id);
    if tabs.is_empty() || !book.tabs.iter().all(|(id, _)| related(id)) {
        return Err(OfficeError::Invalid);
    }
    listed.extend(passed.iter().map(|id| {
        // A tab the importer passes over still has to be among the relationships.
        line(id, "chartsheet", "xl/chartsheets/none.xml")
    }));
    // A part belongs to one tab.
    let mut taken = BTreeSet::new();
    if !tabs.iter().all(|(_, part)| taken.insert(part)) {
        return Err(OfficeError::Invalid);
    }
    // Every table is known before the first formula is judged.
    let mut tables = Vec::with_capacity(tabs.len());
    for (_, part) in &tabs {
        tables.push(tables_of(&mut source, part, &mut book.lookups)?);
    }
    let mut sheets = Sheets::new(book.date1904, strings, book.lookups);
    let titles: HashMap<&str, &str> = book
        .tabs
        .iter()
        .map(|(id, title)| (id.as_str(), title.as_str()))
        .collect();
    let mut kept = HashMap::new();
    for (number, ((id, part), tables)) in (1..).zip(tabs.iter().zip(tables)) {
        let name = format!("xl/worksheets/sheet{number}.xml");
        let title = titles.get(id.as_str()).copied().unwrap_or_default();
        let (clean, of_sheet) = sheets.clean(title, &source.read(part)?, dropped)?;
        kept.insert(id.as_str(), of_sheet);
        out.package.add(&name, &clean)?;
        listed.push(line(id, "worksheet", &name));
        count_beside(&mut source, part, dropped)?;
        out.add_tables(
            &tables,
            &format!("xl/worksheets/_rels/sheet{number}.xml.rels"),
        )?;
    }

    if let Some(part) = theme {
        let theme = source.read(&part)?;
        bounded(&theme)?;
        out.package.add(THEME, &theme)?;
        // An Id no tab has: the importer would take the theme in its place.
        let mut id = "theme".to_owned();
        while titles.contains_key(id.as_str()) || passed.contains(&id) {
            id.push('_');
        }
        listed.push(line(&id, "theme", THEME));
    }
    out.package.add(WORKBOOK_RELS, &relationships(&listed))?;
    let styles = match styles {
        Some(part) => source.read(&part)?,
        // The importer needs one, and not every writer makes one.
        None => b"<styleSheet></styleSheet>".to_vec(),
    };
    out.package
        .add(STYLES, &xlsx_parts::styles(&styles, dropped)?)?;
    // The importer has the sheets in the order of the tabs, those that are worksheets.
    let mut places = Vec::with_capacity(book.tabs.len());
    let mut ordered = Vec::with_capacity(kept.len());
    for (id, _) in &book.tabs {
        places.push(kept.remove(id.as_str()).map(|of_sheet| {
            ordered.push(of_sheet);
            ordered.len() - 1
        }));
    }
    // The name of a chart sheet goes with it.
    let place = |tab: Option<usize>| match tab {
        Some(tab) => places.get(tab).copied().flatten().map(Some),
        None => Some(None),
    };
    let mut names = Vec::with_capacity(book.names.len());
    for mut name in book.names {
        match place(name.tab) {
            Some(tab) => {
                name.tab = tab;
                names.push(name);
            }
            None => dropped.add("definedNames", 1),
        }
    }
    let hidden = book.hidden.into_iter();
    let hidden = hidden.filter_map(|(tab, name)| Some((place(tab)?, name)));
    let hidden = hidden.collect();
    Ok(Prepared {
        package: out.package.finish()?,
        date1904: book.date1904,
        names,
        hidden,
        lookups: sheets.lookups,
        formula_bytes: sheets.formula_bytes,
        kept: ordered,
    })
}

#[derive(Default)]
struct Writing {
    package: StoredPackage,
    tables: u32,
}

/// A table of one sheet: the relationship that names it, and its part.
struct Table {
    id: String,
    xml: Vec<u8>,
}

/// The tables of a sheet, whose names and columns formulas may look up.
fn tables_of(
    source: &mut Source<'_>,
    sheet: &PartName,
    lookups: &mut Lookups,
) -> Result<Vec<Table>, OfficeError> {
    let mut tables = Vec::new();
    for relationship in source.links.relationships(Some(sheet))? {
        if !relationship.is_kind("table") {
            continue;
        }
        let xml = source.read(&part_of(&relationship)?)?;
        bounded(&xml)?;
        let (name, columns) = xlsx_parts::table(&xml)?;
        lookups.table(&name, columns)?;
        tables.push(Table {
            id: relationship.id().to_owned(),
            xml,
        });
    }
    Ok(tables)
}

/// Of what a sheet names beside its tables, comments and shapes are counted and left out.
fn count_beside(
    source: &mut Source<'_>,
    sheet: &PartName,
    dropped: &mut LeftOut,
) -> Result<(), OfficeError> {
    for relationship in source.links.relationships(Some(sheet))? {
        if relationship.is_kind("comments") {
            let comments = source.read(&part_of(&relationship)?)?;
            dropped.add("comments", xlsx_parts::count(&comments, "comment")?);
        } else if relationship.is_kind("drawing") {
            let drawing = part_of(&relationship)?;
            if source.entries.contains_key(&drawing) {
                let shapes = xlsx_parts::count(&source.read(&drawing)?, "sp")?;
                dropped.add("shapes", shapes);
            }
        }
    }
    Ok(())
}

impl Writing {
    /// The importer gets the tables: formulas may refer to them.
    fn add_tables(&mut self, tables: &[Table], rels: &str) -> Result<(), OfficeError> {
        let mut listed = Vec::new();
        for table in tables {
            self.tables += 1;
            let name = format!("xl/tables/table{}.xml", self.tables);
            self.package.add(&name, &table.xml)?;
            listed.push(line(&table.id, "table", &name));
        }
        if !listed.is_empty() {
            self.package.add(rels, &relationships(&listed))?;
        }
        Ok(())
    }
}

/// One relationship to the entry `target`. Absolute, which is the one form the importer resolves
/// as the package means it.
fn line(id: &str, of: &str, target: &str) -> String {
    let (id, of) = (escape(id), kind(of));
    format!(r#"<Relationship Id="{id}" Type="{of}" Target="/{target}"/>"#)
}

fn relationships(lines: &[String]) -> Vec<u8> {
    let lines = lines.concat();
    format!(r#"<Relationships xmlns="{PACKAGE_RELS}">{lines}</Relationships>"#).into_bytes()
}
