use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::{self, Relationship, Target};
use achilles_office::{OfficeError, SafeEntry};

const TYPES: &str = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="XML" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/Slides/slide%201.xml" ContentType="application/slide"/>
</Types>"#;

fn entry(name: &str, data: &str) -> SafeEntry {
    SafeEntry {
        name: name.to_owned(),
        data: data.as_bytes().to_vec(),
    }
}

fn rels(list: &[(&str, &str, &str)]) -> String {
    let items: String = list
        .iter()
        .map(|(id, target, mode)| {
            format!(r#"<Relationship Id="{id}" Type="urn:t" Target="{target}"{mode}/>"#)
        })
        .collect();
    format!(
        r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{items}</Relationships>"#
    )
}

fn package(extra: Vec<SafeEntry>) -> Result<PackageReader, OfficeError> {
    let mut entries = vec![entry("[Content_Types].xml", TYPES)];
    entries.extend(extra);
    PackageReader::new(entries)
}

fn name(text: &str) -> PartName {
    PartName::new(text).unwrap()
}

/// The relationships of `ppt/slides/slide 1.xml`, one per target.
fn from_slide(targets: &[&str]) -> (PackageReader, Vec<Relationship>) {
    let ids: Vec<String> = (0..targets.len())
        .map(|index| format!("r{index}"))
        .collect();
    let list: Vec<(&str, &str, &str)> = targets
        .iter()
        .zip(&ids)
        .map(|(target, id)| (id.as_str(), *target, ""))
        .collect();
    let package = package(vec![
        entry("ppt/slides/slide%201.xml", "<s/>"),
        entry("ppt/slides/_rels/slide%201.xml.rels", &rels(&list)),
        entry("ppt/media/Image 1.PNG", "picture"),
    ])
    .unwrap();
    let list = package
        .relationships(Some(&name("ppt/slides/slide 1.xml")))
        .unwrap();
    (package, list)
}

#[test]
fn a_target_is_resolved_against_its_part() {
    let (package, list) = from_slide(&[
        "../media/image%201.png",
        "/PPT/Media/IMAGE%201.png",
        "%2E%2E/media/./image 1.png",
        "slide%201.xml#anchor",
        "",
    ]);
    for relationship in &list[..3] {
        let Ok(Target::Part(part)) = relationship.target() else {
            panic!("{relationship:?}");
        };
        assert_eq!(package.part(&part).unwrap(), b"picture");
        assert_eq!(package.content_type(&part), Some("image/png"));
    }
    for relationship in &list[3..] {
        let Ok(Target::Part(part)) = relationship.target() else {
            panic!("{relationship:?}");
        };
        assert_eq!(package.part(&part).unwrap(), b"<s/>");
        assert_eq!(package.content_type(&part), Some("application/slide"));
    }
}

#[test]
fn a_target_that_leaves_the_package_is_refused() {
    let (_, list) = from_slide(&[
        "../../../etc/passwd",
        "/../x.xml",
        "%2e%2e/%2e%2e/%2e%2e/x.xml",
        "..%2f..%2f..%2fx.xml",
        "..\\..\\x.xml",
        "//host/share/x.xml",
        "file:///etc/passwd",
        "C:/x.xml",
        "a//b.xml",
        "%00.xml",
        "%ff.xml",
        "../..",
    ]);
    for relationship in &list {
        assert_eq!(
            relationship.target(),
            Err(OfficeError::Invalid),
            "{relationship:?}"
        );
    }
}

#[test]
fn a_missing_part_is_an_error_only_when_it_is_read() {
    let (package, list) = from_slide(&["../media/gone.png"]);
    let Ok(Target::Part(part)) = list[0].target() else {
        panic!("internal");
    };
    assert_eq!(package.part(&part), Err(OfficeError::Invalid));
    assert_eq!(package.relationships(Some(&part)), Ok(Vec::new()));
}

#[test]
fn an_external_target_is_returned_and_never_opened() {
    let mode = r#" TargetMode="External""#;
    let list = rels(&[
        ("a", "../../../secret", mode),
        ("b", "http://example.com/x", mode),
    ]);
    let package = package(vec![entry("_rels/.rels", &list)]).unwrap();
    let list = package.relationships(None).unwrap();
    assert_eq!(
        list[0].target(),
        Ok(Target::External("../../../secret".to_owned()))
    );
    assert_eq!(
        list[1].target(),
        Ok(Target::External("http://example.com/x".to_owned()))
    );
}

#[test]
fn a_cycle_is_followed_only_as_far_as_the_caller_goes() {
    let package = package(vec![
        entry("a.xml", "<a/>"),
        entry("b.xml", "<b/>"),
        entry("_rels/a.xml.rels", &rels(&[("r", "b.xml", "")])),
        entry("_rels/b.xml.rels", &rels(&[("r", "a.xml", "")])),
    ])
    .unwrap();
    let mut part = name("a.xml");
    for _ in 0..5 {
        let Ok(Target::Part(next)) = package.relationships(Some(&part)).unwrap()[0].target() else {
            panic!("internal");
        };
        part = next;
    }
    assert_eq!(part, name("B.XML"));
}

#[test]
fn the_main_part_is_found_by_its_kind_in_both_spellings() {
    for base in [
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
        "http://purl.oclc.org/ooxml/officeDocument/relationships",
    ] {
        let list = rels(&[("a", "docProps/app.xml", ""), ("b", "odd/name.xml", "")])
            .replacen("urn:t", &format!("{base}/extended-properties"), 1)
            .replacen("urn:t", &format!("{base}/officeDocument"), 1);
        let package = package(vec![
            entry("_rels/.rels", &list),
            entry("odd/name.xml", "<d/>"),
            entry("ppt/presentation.xml", "<p/>"),
        ])
        .unwrap();
        assert_eq!(package.main_part(), Ok(name("odd/name.xml")), "{base}");
    }
    assert_eq!(
        relationship::kind("officeDocument"),
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
    );
}

#[test]
fn a_package_without_a_usable_main_part_is_refused() {
    let main = relationship::kind("officeDocument");
    let external = rels(&[("a", "http://x", r#" TargetMode="External""#)]).replace("urn:t", &main);
    let missing = rels(&[("a", "gone.xml", "")]).replace("urn:t", &main);
    for list in [rels(&[]), rels(&[("a", "a.xml", "")]), external, missing] {
        let package = package(vec![entry("_rels/.rels", &list), entry("a.xml", "<a/>")]).unwrap();
        assert_eq!(package.main_part(), Err(OfficeError::Invalid), "{list}");
    }
}

#[test]
fn two_main_parts_are_refused_unless_they_are_one() {
    let main = relationship::kind("officeDocument");
    let read = |first: &str, second: &str| {
        let list = rels(&[("a", first, ""), ("b", second, "")]).replace("urn:t", &main);
        package(vec![
            entry("_rels/.rels", &list),
            entry("a.xml", "<a/>"),
            entry("b.xml", "<b/>"),
        ])
        .unwrap()
        .main_part()
    };
    assert_eq!(read("a.xml", "b.xml"), Err(OfficeError::Invalid));
    assert_eq!(read("a.xml", "/A.XML"), Ok(name("a.xml")));
}

#[test]
fn a_content_type_declared_twice_is_refused() {
    let declare = |items: &str| {
        let types = format!(
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">{items}</Types>"#
        );
        PackageReader::new(vec![entry("[Content_Types].xml", &types)]).map(|_| ())
    };
    let default = |extension: &str, value: &str| {
        format!(r#"<Default Extension="{extension}" ContentType="{value}"/>"#)
    };
    let part =
        |name: &str, value: &str| format!(r#"<Override PartName="{name}" ContentType="{value}"/>"#);
    assert_eq!(declare(&default("png", "a")), Ok(()));
    for twice in [
        default("png", "a") + &default("png", "b"),
        default("png", "a") + &default("PNG", "a"),
        part("/a.xml", "a") + &part("/a.xml", "b"),
        part("/a.xml", "a") + &part("/A.XML", "a"),
        part("/a.xml", "a") + &part("/%61.xml", "a"),
    ] {
        assert_eq!(declare(&twice), Err(OfficeError::Invalid), "{twice}");
    }
}

#[test]
fn a_damaged_package_is_refused() {
    let invalid = |entries| package(entries).map(|_| ());
    assert_eq!(
        PackageReader::new(vec![entry("a.xml", "<a/>")]).map(|_| ()),
        Err(OfficeError::Invalid),
        "no content types"
    );
    // The guard only refuses the same spelling twice.
    for other in ["A.xml", "%61.xml"] {
        assert_eq!(
            invalid(vec![entry("a.xml", "<a/>"), entry(other, "<a/>")]),
            Err(OfficeError::Invalid),
            "{other}"
        );
    }
    assert_eq!(
        invalid(vec![entry("%2e%2e/a.xml", "<a/>")]),
        Err(OfficeError::Invalid)
    );
    let relationships = |list: &str| {
        package(vec![entry("_rels/.rels", list)])
            .unwrap()
            .relationships(None)
            .map(|_| ())
    };
    assert_eq!(
        relationships(&rels(&[("a", "x", ""), ("a", "y", "")])),
        Err(OfficeError::Invalid),
        "one id twice"
    );
    assert_eq!(
        relationships(&rels(&[("a", "x", r#" TargetMode="Other""#)])),
        Err(OfficeError::Invalid)
    );
    assert_eq!(
        relationships(&rels(&[("a", "x", "")]).replace(r#"Id="a""#, "")),
        Err(OfficeError::Invalid)
    );
    assert_eq!(
        relationships("<!DOCTYPE r><r/>"),
        Err(OfficeError::UnsafeXml)
    );
    assert_eq!(relationships("<other/>"), Err(OfficeError::Invalid));
}
