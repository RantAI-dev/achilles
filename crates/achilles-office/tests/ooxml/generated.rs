//! The readers over generated input, from a fixed seed: they answer or refuse, and never
//! panic.

use std::time::{Duration, Instant};

use achilles_office::SafeEntry;
use achilles_office::ooxml::color::{Color, ColorMap, Theme};
use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::units::{Angle, CentiPoints, Emu, Percent, Points};
use achilles_office::ooxml::xml_in::{Node, XmlReader, namespace};

/// xorshift64*.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, limit: usize) -> usize {
        usize::try_from(self.next() % limit.max(1) as u64).unwrap()
    }

    fn pick<'a>(&mut self, list: &[&'a str]) -> &'a str {
        list[self.below(list.len())]
    }

    fn text(&mut self, pieces: &[&str]) -> String {
        (0..self.below(8)).map(|_| self.pick(pieces)).collect()
    }
}

const PATHS: &[&str] = &[
    "/", "..", ".", "a", "b.xml", "%", "2", "e", "F", "%2e", "%2f", "%00", "%ff", "\\", ":", "#",
    "?", " ", "é", "\0", "_rels/", ".rels",
];
const NUMBERS: &[&str] = &[
    "-",
    "+",
    ".",
    "%",
    "0",
    "1",
    "9",
    "99999999999999999999",
    "e",
    "E",
    "inf",
    "NaN",
    " ",
    "é",
    "2147483647",
];
const VALUES: &[&str] = &[
    "FF0000",
    "accent1",
    "phClr",
    "black",
    "dkBlue",
    "med",
    "Grey",
    "window",
    "0",
    "-1",
    "50%",
    "2147483647",
    "-2147483648",
    "",
    "é",
    "&amp;",
    "../a.xml",
    "%2e%2e/x",
];
const NAMES: &[&str] = &[
    "a:p",
    "a:t",
    "a:srgbClr",
    "a:schemeClr",
    "a:sysClr",
    "a:prstClr",
    "a:hslClr",
    "a:scrgbClr",
    "a:tint",
    "a:lumMod",
    "mc:AlternateContent",
    "mc:Choice",
    "mc:Fallback",
    "Relationship",
    "Relationships",
    "Override",
    "Default",
    "x",
];
const ATTRIBUTES: &[&str] = &[
    "val",
    "lastClr",
    "hue",
    "sat",
    "lum",
    "r",
    "g",
    "b",
    "Requires",
    "Id",
    "Type",
    "Target",
    "TargetMode",
    "PartName",
    "ContentType",
    "Extension",
    "r:id",
];
const DAMAGE: &[&str] = &[
    "<",
    ">",
    "</",
    "/>",
    "\"",
    "&",
    "&#x41;",
    "&#0;",
    "xmlns:a=\"\"",
    "xmlns=\"u\"",
    "<![CDATA[",
    "]]>",
    "<!--",
    "<?",
    "p:",
    "\u{0}",
    "é",
];

fn element(random: &mut Random, depth: usize, xml: &mut String) {
    let name = random.pick(NAMES);
    xml.push('<');
    xml.push_str(name);
    for _ in 0..random.below(3) {
        let attribute = random.pick(ATTRIBUTES);
        if !xml[xml.rfind('<').unwrap()..].contains(&format!(" {attribute}=")) {
            let value = if attribute == "Requires" {
                random.pick(&["a", "a mc", "nope", ""])
            } else {
                random.pick(VALUES)
            };
            xml.push_str(&format!(" {attribute}=\"{value}\""));
        }
    }
    xml.push('>');
    for _ in 0..random.below(4) {
        if depth < 6 && random.below(3) > 0 {
            element(random, depth + 1, xml);
        } else {
            xml.push_str(random.pick(&["text", " ", "&amp;", "<![CDATA[<]]>", "<!-- c -->"]));
        }
    }
    xml.push_str("</");
    xml.push_str(name);
    xml.push('>');
}

/// A well-formed document in most turns, a damaged one in the rest.
fn xml(random: &mut Random, root: &str, space: &str) -> Vec<u8> {
    let mut xml = format!(
        r#"<{root} xmlns="{space}" xmlns:a="{}" xmlns:mc="{}" xmlns:r="{}">"#,
        namespace::DRAWING,
        namespace::MARKUP_COMPATIBILITY,
        namespace::RELATIONSHIPS,
    );
    for _ in 0..random.below(5) {
        element(random, 1, &mut xml);
    }
    xml.push_str(&format!("</{root}>"));
    let mut bytes = xml.into_bytes();
    if random.below(3) == 0 {
        for _ in 0..=random.below(3) {
            let at = random.below(bytes.len());
            match random.below(4) {
                0 => bytes.truncate(at),
                1 => {
                    bytes.splice(at..at, random.pick(DAMAGE).bytes());
                }
                2 => {
                    let end = (at + random.below(20)).min(bytes.len());
                    bytes.drain(at..end);
                }
                _ => {
                    if let Some(byte) = bytes.get_mut(at) {
                        *byte = random.next().to_le_bytes()[0];
                    }
                }
            }
        }
    }
    bytes
}

/// Walks a document, reading colours and skipping now and then.
fn walk(random: &mut Random, bytes: &[u8]) -> bool {
    let understood = &[namespace::DRAWING];
    let Ok(mut reader) = XmlReader::new(bytes, understood) else {
        return false;
    };
    loop {
        match reader.next_node() {
            Ok(Node::Start(element)) => {
                if let Ok(Some(color)) = Color::read(&mut reader, &element) {
                    let _ = color.resolve(&Theme::default(), &ColorMap::default());
                } else if random.below(10) == 0 && reader.skip().is_err() {
                    return false;
                }
            }
            Ok(Node::Eof) => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
}

fn package(random: &mut Random) {
    let root_rels = (
        "_rels/.rels".to_owned(),
        xml(random, "Relationships", namespace::PACKAGE_RELATIONSHIPS),
    );
    let types = (
        "[Content_Types].xml".to_owned(),
        xml(random, "Types", namespace::CONTENT_TYPES),
    );
    let part = (format!("a/{}", random.text(PATHS)), b"<a/>".to_vec());
    let entries = [types, root_rels, part]
        .into_iter()
        .map(|(name, data)| SafeEntry { name, data })
        .collect();
    let Ok(package) = PackageReader::new(entries) else {
        return;
    };
    let _ = package.main_part();
    let sources: Vec<PartName> = package.part_names().cloned().collect();
    for source in sources.iter().map(Some).chain([None]) {
        for relationship in package.relationships(source).unwrap_or_default() {
            if let Ok(achilles_office::ooxml::relationship::Target::Part(name)) =
                relationship.target()
            {
                let _ = package.content_type(&name);
                let _ = package.part(&name);
            }
        }
    }
}

#[test]
fn generated_input_never_panics() {
    let started = Instant::now();
    let mut random = Random(0x5EED_0FF1_CE00_0001);
    for _ in 0..3_000 {
        let number = random.text(NUMBERS);
        let _ = (
            Emu::parse(&number),
            Points::parse(&number).map(|points| (points.to_emu(), points.to_centipoints())),
            CentiPoints::parse(&number),
            Angle::parse(&number).map(Angle::normalized),
            Percent::parse(&number),
        );
        let path = random.text(PATHS);
        let source = PartName::new(&random.text(PATHS)).ok();
        let _ = PartName::resolve(source.as_ref(), &path);
    }
    let mut read = 0;
    for _ in 0..600 {
        let bytes = xml(&mut random, "root", namespace::DRAWING);
        read += usize::from(walk(&mut random, &bytes));
    }
    // Most documents must get through, or the loop tests only the guard.
    assert!(read > 200, "{read} read through");
    for _ in 0..300 {
        package(&mut random);
    }
    let took = started.elapsed();
    assert!(took < Duration::from_secs(20), "{took:?}");
    println!("generated input took {took:?}, {read} of 600 documents read through");
}
