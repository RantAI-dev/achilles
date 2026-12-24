use achilles_office::OfficeError;
use achilles_office::ooxml::xml_in::{Element, Node, XmlReader, namespace};
use achilles_office::ooxml::xml_out::document;

const A: &str = namespace::DRAWING;
const R: &str = namespace::RELATIONSHIPS;
const P14: &str = "urn:example:known";

/// The document as one line per node: `<namespace|name attr=value`, `>`, `"text"`.
fn trace(xml: &str, understood: &'static [&'static str]) -> Result<Vec<String>, OfficeError> {
    let mut reader = XmlReader::new(xml.as_bytes(), understood)?;
    let mut lines = Vec::new();
    loop {
        match reader.next_node()? {
            Node::Start(element) => {
                let mut line = format!("<{}|{}", element.namespace(), element.local_name());
                for (space, name, value) in element.attributes() {
                    line.push_str(&format!(" {space}|{name}={value}"));
                }
                lines.push(line);
            }
            Node::End => lines.push(">".to_owned()),
            Node::Text(text) => lines.push(format!("{text:?}")),
            Node::Eof => return Ok(lines),
        }
    }
}

fn names(xml: &str, understood: &'static [&'static str]) -> Vec<String> {
    trace(xml, understood)
        .unwrap()
        .into_iter()
        .filter_map(|line| line.strip_prefix('<').map(str::to_owned))
        .map(|line| {
            let name = line.split_once('|').unwrap().1;
            name.split(' ').next().unwrap().to_owned()
        })
        .collect()
}

fn next_start(reader: &mut XmlReader<'_>) -> Option<Element> {
    loop {
        match reader.next_node().unwrap() {
            Node::Start(element) => return Some(element),
            Node::Eof => return None,
            _ => {}
        }
    }
}

#[test]
fn any_prefix_and_a_default_namespace_mean_the_same() {
    let expected = vec![
        format!("<{A}|p |lang=en {R}|id=rId1"),
        format!("<{A}|t"),
        "\"x\"".to_owned(),
        ">".to_owned(),
        ">".to_owned(),
    ];
    for xml in [
        format!(r#"<a:p xmlns:a="{A}" xmlns:r="{R}" lang="en" r:id="rId1"><a:t>x</a:t></a:p>"#),
        format!(r#"<z:p xmlns:z="{A}" xmlns:q="{R}" lang="en" q:id="rId1"><z:t>x</z:t></z:p>"#),
        format!(r#"<p xmlns="{A}" xmlns:r="{R}" lang="en" r:id="rId1"><t>x</t></p>"#),
    ] {
        assert_eq!(trace(&xml, &[]).unwrap(), expected, "{xml}");
    }
}

#[test]
fn the_strict_namespaces_read_as_the_transitional_ones() {
    let xml = r#"<a:p xmlns:a="http://purl.oclc.org/ooxml/drawingml/main"
        xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships" r:id="rId1"/>"#;
    assert_eq!(
        trace(xml, &[]).unwrap(),
        vec![format!("<{A}|p {R}|id=rId1"), ">".to_owned()]
    );
}

#[test]
fn the_strict_presentation_and_word_namespaces_read_as_the_transitional_ones() {
    for (strict, known, local) in [
        (
            "http://purl.oclc.org/ooxml/presentationml/main",
            namespace::PRESENTATION,
            "sld",
        ),
        (
            "http://purl.oclc.org/ooxml/wordprocessingml/main",
            namespace::WORDPROCESSING,
            "document",
        ),
    ] {
        let xml = format!(r#"<x:{local} xmlns:x="{strict}"/>"#);
        let expected = vec![format!("<{known}|{local}"), ">".to_owned()];
        assert_eq!(trace(&xml, &[]).unwrap(), expected);
        // The transitional spelling is the constant itself.
        let xml = format!(r#"<x:{local} xmlns:x="{known}"/>"#);
        assert_eq!(trace(&xml, &[]).unwrap(), expected);
    }
    assert_eq!(
        (namespace::PRESENTATION, namespace::WORDPROCESSING),
        (
            "http://schemas.openxmlformats.org/presentationml/2006/main",
            "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        )
    );
}

#[test]
fn references_directly_inside_alternate_content_are_dropped_like_its_text() {
    let xml = concat!(
        r#"<r xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">"#,
        "<mc:AlternateContent>&amp;&#65;<mc:Fallback>x</mc:Fallback>&lt;</mc:AlternateContent>",
        "</r>",
    );
    assert_eq!(trace(xml, &[]).unwrap(), ["<|r", "\"x\"", ">"]);
}

#[test]
fn attributes_and_text_are_unescaped_and_joined() {
    let xml =
        "<t v='&lt;&#65;&amp;&quot;'>a &amp; b<!-- c -->&#x1F600;<![CDATA[<&>]]>\r\nz\u{2028}</t>";
    assert_eq!(
        trace(xml, &[]).unwrap(),
        vec![
            "<|t |v=<A&\"".to_owned(),
            format!("{:?}", "a & b😀<&>\nz\u{2028}"),
            ">".to_owned(),
        ]
    );
}

#[test]
fn what_the_writer_wrote_reads_back() {
    let value = " <a>&\"'\t\r\nb ";
    let text = " x\r\ny & <z> 😀 ";
    let bytes = document("r", &[], |writer| {
        writer.text_element("t", &[("v", value)], text);
        Ok(())
    })
    .unwrap();
    let mut reader = XmlReader::new(&bytes, &[]).unwrap();
    assert!(matches!(reader.next_node().unwrap(), Node::Start(_)));
    let Node::Start(element) = reader.next_node().unwrap() else {
        panic!("expected <t>");
    };
    assert_eq!(element.attr("v"), Some(value));
    assert_eq!(reader.next_node().unwrap(), Node::Text(text.to_owned()));
}

#[test]
fn alternate_content_takes_the_understood_choice_and_else_the_fallback() {
    let xml = r#"<root xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
            xmlns:k="urn:example:known">
        <mc:AlternateContent>
            <mc:Choice Requires="u" xmlns:u="urn:example:unknown"><unknown/></mc:Choice>
            <mc:Choice Requires="k"><first><in/></first></mc:Choice>
            <mc:Choice Requires="k"><second/></mc:Choice>
            <mc:Fallback><fallback/></mc:Fallback>
        </mc:AlternateContent>
        <after/>
    </root>"#;
    assert_eq!(names(xml, &[P14]), ["root", "first", "in", "after"]);
    assert_eq!(names(xml, &[]), ["root", "fallback", "after"]);
    // Every prefix of `Requires` must be understood, and each must be declared.
    let both = xml.replace("Requires=\"k\"", "Requires=\"k nope\"");
    assert_eq!(names(&both, &[P14]), ["root", "fallback", "after"]);
}

#[test]
fn a_nested_alternate_content_and_one_without_a_fallback() {
    let xml = r#"<root xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
            xmlns:k="urn:example:known">
        <mc:AlternateContent>
            <mc:Choice Requires="k">
                <mc:AlternateContent><mc:Fallback><inner/></mc:Fallback></mc:AlternateContent>
            </mc:Choice>
        </mc:AlternateContent>
        <mc:AlternateContent><mc:Choice Requires="k"><only/></mc:Choice></mc:AlternateContent>
        <after/>
    </root>"#;
    assert_eq!(names(xml, &[P14]), ["root", "inner", "only", "after"]);
    assert_eq!(names(xml, &[]), ["root", "after"]);
}

#[test]
fn skip_leaves_the_element_and_its_namespaces() {
    let xml = format!(
        r#"<r xmlns:p="{A}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
            <s xmlns:p="urn:other"><s><p:x/>text</s></s>
            <p:after/>
            <mc:AlternateContent><mc:Fallback><q/><q2/></mc:Fallback></mc:AlternateContent>
            <last/>
        </r>"#
    );
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    let start = |reader: &mut XmlReader<'_>| next_start(reader).unwrap();
    assert_eq!(start(&mut reader).local_name(), "r");
    assert_eq!(start(&mut reader).local_name(), "s");
    reader.skip().unwrap();
    let after = start(&mut reader);
    assert_eq!((after.namespace(), after.local_name()), (A, "after"));
    reader.skip().unwrap();
    // Skipping from inside a chosen branch leaves the element around the branch.
    assert_eq!(start(&mut reader).local_name(), "q");
    reader.skip().unwrap();
    assert_eq!(start(&mut reader).local_name(), "q2");
    reader.skip().unwrap();
    reader.skip().unwrap();
    assert_eq!(reader.next_node().unwrap(), Node::Eof);
}

#[test]
fn skipping_the_parent_from_inside_a_branch_ends_the_parent() {
    let xml = r#"<r xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <parent><mc:AlternateContent><mc:Fallback><a/><b/></mc:Fallback></mc:AlternateContent><c/></parent>
        <d/>
    </r>"#;
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    let mut seen = Vec::new();
    while let Some(element) = next_start(&mut reader) {
        let name = element.local_name().to_owned();
        if name == "a" {
            reader.skip().unwrap(); // the rest of <a>
            reader.skip().unwrap(); // the rest of <parent>
        }
        seen.push(name);
    }
    assert_eq!(seen, ["r", "parent", "a", "d"]);
}

#[test]
fn one_attribute_under_two_prefixes_is_refused() {
    // `validate_xml` compares the names as written, and these differ only there.
    let twice = r#"<x xmlns:a="urn:r" xmlns:b="urn:r" a:id="1" b:id="2"/>"#;
    assert_eq!(trace(twice, &[]), Err(OfficeError::Invalid));
    // The two spellings of one namespace read as one, so they collide too.
    let spellings = format!(
        r#"<x xmlns:a="{R}" xmlns:b="http://purl.oclc.org/ooxml/officeDocument/relationships" a:id="1" b:id="2"/>"#
    );
    assert_eq!(trace(&spellings, &[]), Err(OfficeError::Invalid));
    // One local name in different namespaces, or in one and in none, is two attributes.
    let apart = r#"<x xmlns:a="urn:r" xmlns:b="urn:s" id="0" a:id="1" b:id="2"/>"#;
    assert_eq!(
        trace(apart, &[]).unwrap(),
        ["<|x |id=0 urn:r|id=1 urn:s|id=2", ">"]
    );
}

#[test]
fn a_choice_that_requires_nothing_is_passed_over_for_the_fallback() {
    // `Requires` is mandatory, and the fallback is the content meant for every reader.
    for choice in [
        "<mc:Choice>",
        "<mc:Choice Requires=\"\">",
        "<mc:Choice Requires=\" \">",
    ] {
        let xml = format!(
            r#"<r xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:AlternateContent>{choice}<chosen/></mc:Choice><mc:Fallback><fallback/></mc:Fallback></mc:AlternateContent></r>"#
        );
        assert_eq!(names(&xml, &[P14]), ["r", "fallback"], "{choice}");
    }
}

fn nested(depth: usize) -> String {
    format!("{}{}", "<a>".repeat(depth), "</a>".repeat(depth))
}

#[test]
fn depth_128_is_read_and_129_is_refused() {
    assert_eq!(names(&nested(128), &[]).len(), 128);
    assert_eq!(trace(&nested(129), &[]), Err(OfficeError::PayloadTooLarge));
    // Skipping counts the same depth.
    let xml = nested(129);
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    assert!(matches!(reader.next_node().unwrap(), Node::Start(_)));
    assert_eq!(reader.skip(), Err(OfficeError::PayloadTooLarge));
}

#[test]
fn a_flood_of_namespace_declarations_is_refused() {
    // Every name is resolved against all the declarations in scope.
    let declare = |from: usize| -> String {
        (from..from + 200)
            .map(|index| format!(" xmlns:n{index}=\"urn:{index}\""))
            .collect()
    };
    let xml = format!(
        "<a{}><b{}><c{}/></b></a>",
        declare(0),
        declare(200),
        declare(400)
    );
    assert_eq!(trace(&xml, &[]), Err(OfficeError::PayloadTooLarge));
    // Sibling scopes do not add up.
    let siblings = format!("<a>{}</a>", format!("<b{}/>", declare(0)).repeat(10));
    assert_eq!(names(&siblings, &[]).len(), 11);
}

#[test]
fn what_the_guard_refuses_is_never_read() {
    assert_eq!(trace("<!DOCTYPE a><a/>", &[]), Err(OfficeError::UnsafeXml));
    assert_eq!(trace("<a>&nbsp;</a>", &[]), Err(OfficeError::UnsafeXml));
    assert_eq!(trace("<a><b></a>", &[]), Err(OfficeError::Invalid));
    assert_eq!(trace("<p:a/>", &[]), Err(OfficeError::Invalid));
    assert_eq!(trace("<a q:b=\"1\"/>", &[]), Err(OfficeError::Invalid));
}

#[test]
fn the_xml_namespace_finds_the_attributes_of_its_prefix() {
    let xml = r#"<t xml:space="preserve"> </t>"#;
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    let element = next_start(&mut reader).unwrap();
    assert_eq!(element.attr_in(namespace::XML, "space"), Some("preserve"));
}

/// A part with `count` attributes in all, one of them a namespace declaration.
fn with_attributes(count: usize) -> String {
    let element = |carried: usize| -> String {
        let attributes: String = (0..carried).map(|at| format!(" a{at}=''")).collect();
        format!("<e{attributes}/>")
    };
    let rest = count - 1;
    format!(
        "<r xmlns:n='urn:n'>{}{}</r>",
        element(100).repeat(rest / 100),
        element(rest % 100)
    )
}

fn read_through(xml: &str) -> Result<(), OfficeError> {
    let mut reader = XmlReader::new(xml.as_bytes(), &[])?;
    while reader.next_node()? != Node::Eof {}
    Ok(())
}

#[test]
fn the_attributes_of_a_part_are_limited() {
    assert_eq!(read_through(&with_attributes(2_000_000)), Ok(()));
    let error = read_through(&with_attributes(2_000_001)).unwrap_err();
    assert_eq!(error, OfficeError::PayloadTooLarge);
    assert_eq!(error.status(), 413);
    assert_eq!(error.code(), "payload_too_large");
}

#[test]
fn the_attributes_in_a_skipped_element_are_limited() {
    let xml = with_attributes(2_000_001);
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    next_start(&mut reader).unwrap();
    assert_eq!(reader.skip(), Err(OfficeError::PayloadTooLarge));
}
