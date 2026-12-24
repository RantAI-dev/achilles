use std::io::Cursor;

use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::package_write::PackageWriter;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::{self, Target};
use achilles_office::ooxml::xml_in::namespace;
use achilles_office::{OfficeError, OfficeFormat, SafeEntry, extract_safe_entries};

const SLIDE: &str = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const MAIN: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";
const PICTURE: &[u8] = b"\x89PNG\r\n\x1a\nnot really pixels, but long enough to deflate: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn deck() -> PackageWriter {
    let mut writer = PackageWriter::new();
    let main = relationship::kind("officeDocument");
    assert_eq!(
        writer.relate(None, &main, "/ppt/presentation.xml").unwrap(),
        "rId1"
    );
    // A relationship may come before the part it names.
    let slide = writer
        .relate(
            Some("ppt/presentation.xml"),
            &relationship::kind("slide"),
            "ppt/slides/slide1.xml",
        )
        .unwrap();
    assert_eq!(slide, "rId1");
    writer
        .add_part("ppt/presentation.xml", MAIN, b"<p/>".to_vec())
        .unwrap();
    writer
        .add_part("/ppt/slides/slide1.xml", SLIDE, b"<s>one</s>".to_vec())
        .unwrap();
    writer
        .add_part("ppt/media/image1.png", "image/png", PICTURE.to_vec())
        .unwrap();
    let picture = writer
        .relate(
            Some("ppt/slides/slide1.xml"),
            &relationship::kind("image"),
            "ppt/media/image1.png",
        )
        .unwrap();
    let link = writer
        .relate_external(
            Some("ppt/slides/slide1.xml"),
            &relationship::kind("hyperlink"),
            "https://example.com/?a=1&b=<2>",
        )
        .unwrap();
    assert_eq!((picture.as_str(), link.as_str()), ("rId1", "rId2"));
    writer
}

fn name(text: &str) -> PartName {
    PartName::new(text).unwrap()
}

#[test]
fn a_written_package_passes_the_guard_and_reads_back() {
    let bytes = deck().write(1_000_000).unwrap();
    let entries = extract_safe_entries(&bytes, OfficeFormat::Pptx).unwrap();
    let order: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(
        order,
        [
            "[Content_Types].xml",
            "_rels/.rels",
            "ppt/presentation.xml",
            "ppt/_rels/presentation.xml.rels",
            "ppt/slides/slide1.xml",
            "ppt/slides/_rels/slide1.xml.rels",
            "ppt/media/image1.png",
        ]
    );
    let package = PackageReader::new(entries).unwrap();
    let main = package.main_part().unwrap();
    assert_eq!(main.as_str(), "/ppt/presentation.xml");
    assert_eq!(package.content_type(&main), Some(MAIN));
    assert_eq!(package.part(&main).unwrap(), b"<p/>");
    let slides = package.relationships(Some(&main)).unwrap();
    let Target::Part(slide) = slides[0].target().unwrap() else {
        panic!("internal");
    };
    assert_eq!(package.content_type(&slide), Some(SLIDE));
    assert_eq!(package.part(&slide).unwrap(), b"<s>one</s>");
    let links = package.relationships(Some(&slide)).unwrap();
    assert!(links[0].is_kind("image"));
    assert_eq!(
        links[0].target(),
        Ok(Target::Part(name("ppt/media/image1.png")))
    );
    assert_eq!(
        package.part(&name("ppt/media/image1.png")).unwrap(),
        PICTURE
    );
    assert_eq!(
        package.content_type(&name("ppt/media/image1.png")),
        Some("image/png")
    );
    assert_eq!(
        links[1].target(),
        Ok(Target::External(
            "https://example.com/?a=1&b=<2>".to_owned()
        ))
    );
}

#[test]
fn the_same_input_gives_the_same_bytes_and_no_clock() {
    let bytes = deck().write(1_000_000).unwrap();
    assert_eq!(deck().write(1_000_000).unwrap(), bytes);
    let mut archive = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).unwrap();
        assert_eq!(entry.last_modified(), Some(zip::DateTime::default()));
        let expected = if entry.name() == "ppt/media/image1.png" {
            zip::CompressionMethod::Stored
        } else {
            zip::CompressionMethod::Deflated
        };
        assert_eq!(entry.compression(), expected, "{}", entry.name());
    }
}

#[test]
fn two_types_under_one_extension_each_keep_theirs() {
    let mut writer = PackageWriter::new();
    for (part, content_type) in [
        ("m/a.bin", "application/one"),
        ("m/b.BIN", "application/two"),
        ("m/c.bin", "application/one"),
        ("m/noextension", "application/three"),
    ] {
        writer.add_part(part, content_type, vec![1]).unwrap();
    }
    let bytes = writer.write(1_000_000).unwrap();
    let package =
        PackageReader::new(extract_safe_entries(&bytes, OfficeFormat::Pptx).unwrap()).unwrap();
    for (part, content_type) in [
        ("m/a.bin", "application/one"),
        ("m/b.BIN", "application/two"),
        ("m/c.bin", "application/one"),
        ("m/noextension", "application/three"),
    ] {
        assert_eq!(
            package.content_type(&name(part)),
            Some(content_type),
            "{part}"
        );
    }
}

#[test]
fn the_cap_stops_the_writer() {
    let length = deck().write(u64::MAX).unwrap().len() as u64;
    assert!(deck().write(length).is_ok());
    for cap in [0, 100, length / 2, length - 1] {
        assert_eq!(
            deck().write(cap),
            Err(OfficeError::PayloadTooLarge),
            "{cap}"
        );
    }
    // A picture far over the cap, and XML that only deflates under it.
    let mut writer = PackageWriter::new();
    writer
        .add_part("m/big.png", "image/png", vec![0; 1_000_000])
        .unwrap();
    assert_eq!(writer.write(10_000), Err(OfficeError::PayloadTooLarge));
    let mut writer = PackageWriter::new();
    let xml = format!("<a>{}</a>", "x".repeat(1_000_000));
    writer
        .add_part("m/big.xml", "application/xml", xml.into_bytes())
        .unwrap();
    assert!(writer.write(10_000).is_ok());
}

#[test]
fn many_links_over_many_parts_get_their_ids_in_call_order() {
    let part = |index: usize| format!("p/{index}.xml");
    let mut writer = PackageWriter::new();
    for index in 0..500 {
        writer
            .add_part(&part(index), "application/xml", b"<a/>".to_vec())
            .unwrap();
    }
    // Every part in turn, 40 times, so that no source's links lie together.
    for turn in 0..40 {
        for index in 0..500 {
            let id = writer
                .relate(Some(&part(index)), "urn:t", &part((index + turn) % 500))
                .unwrap();
            assert_eq!(id, format!("rId{}", turn + 1));
        }
    }
    let bytes = writer.write(10_000_000).unwrap();
    let package =
        PackageReader::new(extract_safe_entries(&bytes, OfficeFormat::Pptx).unwrap()).unwrap();
    let links = package.relationships(Some(&name(&part(7)))).unwrap();
    assert_eq!(links.len(), 40);
    for (turn, link) in links.iter().enumerate() {
        assert_eq!(link.id(), format!("rId{}", turn + 1));
        assert_eq!(
            link.target(),
            Ok(Target::Part(name(&part((7 + turn) % 500))))
        );
    }
}

#[test]
fn a_part_name_twice_is_refused() {
    let mut writer = PackageWriter::new();
    writer.add_part("a/b.xml", "x", Vec::new()).unwrap();
    for again in ["a/b.xml", "/a/b.xml", "A/B.XML"] {
        let error = writer.add_part(again, "x", Vec::new()).unwrap_err();
        assert_eq!(error.code(), "internal", "{again}");
    }
}

#[test]
fn a_part_name_the_writer_cannot_spell_is_refused() {
    let mut writer = PackageWriter::new();
    for bad in [
        "",
        "/",
        "a//b.xml",
        "a/../b.xml",
        "a/b.",
        "a b.xml",
        "a%20b.xml",
        "a\\b.xml",
        "ü.xml",
        "[Content_Types].xml",
        "_rels/.rels",
        "a/_rels/b.xml",
        "a/b.rels",
    ] {
        let error = writer.add_part(bad, "x", Vec::new()).unwrap_err();
        assert_eq!(error.code(), "internal", "{bad:?}");
    }
}

#[test]
fn a_relationship_to_a_part_that_is_not_there_is_refused() {
    let kind = relationship::kind("slide");
    let mut writer = PackageWriter::new();
    writer.relate(None, &kind, "a/missing.xml").unwrap();
    assert_eq!(writer.write(1_000_000).unwrap_err().code(), "internal");
    let mut writer = PackageWriter::new();
    writer.add_part("a/there.xml", "x", Vec::new()).unwrap();
    writer
        .relate(Some("a/missing.xml"), &kind, "a/there.xml")
        .unwrap();
    assert_eq!(writer.write(1_000_000).unwrap_err().code(), "internal");
}

/// A package with these entries in its content types and in its relationships; the number of
/// relationships it reads.
fn read(types: String, links: String) -> Result<usize, OfficeError> {
    let part = |name: &str, root: &str, space: &str, entries: String| SafeEntry {
        name: name.to_owned(),
        data: format!("<{root} xmlns='{space}'>{entries}</{root}>").into_bytes(),
    };
    let package = PackageReader::new(vec![
        part(
            "[Content_Types].xml",
            "Types",
            namespace::CONTENT_TYPES,
            types,
        ),
        part(
            "_rels/.rels",
            "Relationships",
            namespace::PACKAGE_RELATIONSHIPS,
            links,
        ),
    ])?;
    Ok(package.relationships(None)?.len())
}

fn types(count: usize) -> String {
    (0..count)
        .map(|at| format!("<Default Extension='e{at}' ContentType='a/b'/>"))
        .collect()
}

fn links(count: usize) -> String {
    (0..count)
        .map(|at| format!("<Relationship Id='r{at}' Type='t' Target='u'/>"))
        .collect()
}

/// Entries with `count` attributes in all.
fn carrying(count: usize) -> String {
    let entry = |carried: usize| -> String {
        let attributes: String = (0..carried).map(|at| format!(" a{at}=''")).collect();
        format!("<e{attributes}/>")
    };
    format!("{}{}", entry(100).repeat(count / 100), entry(count % 100))
}

fn assert_too_large(found: Result<usize, OfficeError>) {
    let error = found.expect_err("expected PayloadTooLarge");
    assert_eq!(error, OfficeError::PayloadTooLarge);
    assert_eq!(error.status(), 413);
    assert_eq!(error.code(), "payload_too_large");
}

#[test]
fn the_entries_of_the_content_types_are_limited() {
    assert_eq!(read(types(65_536), String::new()), Ok(0));
    assert_too_large(read(types(65_537), String::new()));
}

#[test]
fn the_entries_of_relationships_are_limited() {
    assert_eq!(read(String::new(), links(65_536)), Ok(65_536));
    assert_too_large(read(String::new(), links(65_537)));
}

#[test]
fn the_attributes_of_the_entries_are_limited() {
    assert_eq!(read(String::new(), carrying(500_000)), Ok(0));
    assert_too_large(read(String::new(), carrying(500_001)));
}
