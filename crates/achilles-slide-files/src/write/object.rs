//! The objects of a page: shapes, lines, pictures, tables and groups.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_out::XmlWriter;
use achilles_slide_codec::deck::{Content, Element, Paragraph, Picture, Source, Sourced};
use achilles_slide_codec::props::Fit;
use achilles_slide_codec::shapes::SHAPES;

use super::paint::{blip, geometry, line, source, stretch, transform};
use super::refs::PageRefs;
use super::text::{hyperlink, level_styles, paragraphs};
use super::xml::Attributes;
use crate::adjust;

/// The value, only where the element itself set it.
pub(super) fn own<T>(value: &Sourced<T>) -> Option<&T> {
    (value.from == Source::Own).then_some(&value.value)
}

/// Whether the object stands in the file. A picture without a file does not.
fn stands(page: &mut PageRefs<'_, '_>, element: &Element) -> bool {
    match &element.content {
        Content::Image(Picture {
            image: Some(image), ..
        }) => {
            let found = page.shared.has_picture(image);
            page.shared.missing += u64::from(!found);
            found
        }
        // A picture placeholder without a picture stays a placeholder.
        Content::Image(_) => element.placeholder.is_some(),
        Content::Table(table) => !table.rows.is_empty() && !table.cols.is_empty(),
        _ => true,
    }
}

/// All objects of one page, in drawing order. The objects of a group stay one only when they
/// stand next to each other and none is a placeholder or a table, which PowerPoint cannot group.
pub(super) fn objects(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    elements: &[Element],
) -> Result<(), OfficeError> {
    let shown: Vec<&Element> = elements.iter().filter(|e| stands(page, e)).collect();
    let mut at = 0;
    let mut apart: Vec<&str> = Vec::new();
    while let Some(first) = shown.get(at) {
        let rest = shown.get(at..).unwrap_or_default();
        let run = match &first.group {
            Some(group) => {
                let same = |e: &&&Element| e.group.as_ref() == Some(group);
                let run = rest.iter().take_while(same).count();
                let all = shown.iter().filter(|e| e.group.as_ref() == Some(group));
                let all: Vec<_> = all.collect();
                let may_group = |e: &Element| {
                    e.placeholder.is_none() && !matches!(e.content, Content::Table(_))
                };
                let together = run == all.len() && all.iter().all(|e| may_group(e));
                if run > 1 && together {
                    write_group(page, writer, rest.get(..run).unwrap_or_default())?;
                    at += run;
                    continue;
                }
                if all.len() > 1 && !apart.contains(&group.as_str()) {
                    apart.push(group);
                    page.shared.ungrouped += 1;
                }
                1
            }
            None => 1,
        };
        write_object(page, writer, first)?;
        at += run;
    }
    Ok(())
}

/// A group whose own coordinates are those of the slide.
fn write_group(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    members: &[&Element],
) -> Result<(), OfficeError> {
    let corners = members.iter().map(|element| {
        let [x, y, width, height] = element.frame.value;
        [x, y, x + width, y + height]
    });
    let [left, top, right, bottom] = corners
        .reduce(|a, b| {
            [
                a[0].min(b[0]),
                a[1].min(b[1]),
                a[2].max(b[2]),
                a[3].max(b[3]),
            ]
        })
        .unwrap_or_default();
    let id = page.next_object();
    writer.element("p:grpSp", &[], |writer| {
        writer.element("p:nvGrpSpPr", &[], |writer| {
            let name = format!("Group {}", id - 1);
            let attributes = Attributes::new().with("id", id).with("name", name);
            attributes.empty(writer, "p:cNvPr");
            writer.empty("p:cNvGrpSpPr", &[]);
            writer.empty("p:nvPr", &[]);
        });
        writer.element("p:grpSpPr", &[], |writer| {
            writer.element("a:xfrm", &[], |writer| {
                for (offset, extent) in [("a:off", "a:ext"), ("a:chOff", "a:chExt")] {
                    let corner = Attributes::new().with("x", left).with("y", top);
                    corner.empty(writer, offset);
                    let size = Attributes::new().with("cx", right - left);
                    size.with("cy", bottom - top).empty(writer, extent);
                }
            });
        });
        for element in members {
            write_object(page, writer, element)?;
        }
        Ok(())
    })
}

/// `p:cNvPr` with the id, the name, the alternative text and the link of an element.
pub(super) fn properties(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    element: &Element,
    kind: &str,
) -> Result<(), OfficeError> {
    let id = page.next_object();
    let name = element.name.clone().unwrap_or_else(|| {
        let kind = element.placeholder.map_or(kind, |_| "Placeholder");
        format!("{kind} {}", id - 1)
    });
    let click = element.link.as_ref().map(|link| page.hyperlink(link));
    let click = click.transpose()?.flatten();
    let attributes = Attributes::new().with("id", id).with("name", name);
    let attributes = attributes.maybe("descr", element.alt.as_ref());
    attributes.element(writer, "p:cNvPr", |writer| {
        if let Some(click) = &click {
            hyperlink(writer, click);
        }
    });
    Ok(())
}

/// `p:nvPr` with the placeholder an element is.
fn placeholder(writer: &mut XmlWriter, element: &Element) {
    writer.element("p:nvPr", &[], |writer| {
        let Some((role, index)) = element.placeholder else {
            return;
        };
        let kind = match role {
            "centerTitle" => "ctrTitle",
            "subtitle" => "subTitle",
            "object" => "obj",
            "picture" => "pic",
            "date" => "dt",
            "footer" => "ftr",
            "number" => "sldNum",
            other => other,
        };
        let attributes = Attributes::new().with("type", kind);
        attributes
            .maybe("idx", (index != 0).then_some(index))
            .empty(writer, "p:ph");
    });
}

/// `a:xfrm` and the preset shape. A placeholder inherits what it did not set; any other object
/// has nobody to inherit from.
fn shape_of(writer: &mut XmlWriter, element: &Element) {
    if matches!(element.frame.from, Source::Own | Source::Default) {
        let frame = element.frame.value;
        transform(
            writer,
            "a:xfrm",
            frame,
            element.rot.value,
            element.flip.value,
        );
    }
    if element.placeholder.is_none() || element.geom.from == Source::Own {
        let name = element.geom.value.as_str();
        let line = matches!(element.content, Content::Line { .. });
        // A shape name that no reader draws is drawn as `rect` (R9).
        let preset = match name {
            "straight" => "line",
            _ if line || SHAPES.contains(&name) => name,
            _ => "rect",
        };
        let values = own(&element.adjust).and_then(Option::as_deref);
        let values = values.unwrap_or_default();
        let values = if adjust::names(preset).is_empty() {
            &[]
        } else {
            values
        };
        geometry(writer, preset, values);
    }
}

fn write_object(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    element: &Element,
) -> Result<(), OfficeError> {
    match &element.content {
        Content::Text(body) => write_shape(page, writer, element, Some(body), "TextBox"),
        Content::Shape(body) => write_shape(page, writer, element, Some(body), "Shape"),
        Content::Line { ends } => write_line(page, writer, element, *ends),
        Content::Image(picture) => match &picture.image {
            Some(image) => write_picture(page, writer, element, picture, image),
            None => write_shape(page, writer, element, None, "Picture"),
        },
        Content::Table(table) => page.table(writer, element, table),
    }
}

fn write_shape(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    element: &Element,
    body: Option<&[Paragraph]>,
    kind: &str,
) -> Result<(), OfficeError> {
    writer.element("p:sp", &[], |writer| {
        writer.element("p:nvSpPr", &[], |writer| {
            properties(page, writer, element, kind)?;
            let typed = element.placeholder.is_none() && kind == "TextBox";
            let attributes = Attributes::new().maybe("txBox", typed.then_some(1));
            attributes.element(writer, "p:cNvSpPr", |writer| {
                if element.placeholder.is_some() {
                    writer.empty("a:spLocks", &[("noGrp", "1")]);
                }
            });
            placeholder(writer, element);
            Ok::<_, OfficeError>(())
        })?;
        writer.element("p:spPr", &[], |writer| {
            shape_of(writer, element);
            if let Some(fill) = own(&element.fill) {
                let [_, _, width, height] = element.frame.value;
                page.fill(writer, fill, [width, height])?;
            }
            line(writer, "a:ln", own(&element.stroke), ["none"; 2]);
            Ok::<_, OfficeError>(())
        })?;
        let Some(body) = body else {
            return Ok(());
        };
        writer.element("p:txBody", &[], |writer| {
            body_properties(writer, element);
            writer.element("a:lstStyle", &[], |writer| {
                level_styles(writer, &element.levels);
            });
            paragraphs(page, writer, &element.levels, body)
        })
    })
}

fn body_properties(writer: &mut XmlWriter, element: &Element) {
    let inset = own(&element.inset);
    let anchor = own(&element.v_align).map(|align| anchor(align));
    let attributes = ["lIns", "tIns", "rIns", "bIns"].into_iter().enumerate();
    let attributes = attributes.fold(Attributes::new(), |attributes, (side, name)| {
        attributes.maybe(name, inset.and_then(|inset| inset.get(side)))
    });
    let attributes = attributes.maybe("anchor", anchor);
    attributes.element(writer, "a:bodyPr", |writer| match own(&element.fit) {
        Some(Fit::None) => writer.empty("a:noAutofit", &[]),
        Some(Fit::Grow) => writer.empty("a:spAutoFit", &[]),
        Some(Fit::Shrink {
            font_scale,
            space_cut,
        }) => {
            let attributes = Attributes::new().with("fontScale", font_scale);
            let attributes = attributes.with("lnSpcReduction", space_cut);
            attributes.empty(writer, "a:normAutofit");
        }
        None => {}
    });
}

/// `vAlign` as `anchor` says it.
pub(super) fn anchor(align: &str) -> &'static str {
    match align {
        "middle" => "ctr",
        "bottom" => "b",
        _ => "t",
    }
}

fn write_line(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    element: &Element,
    ends: [&str; 2],
) -> Result<(), OfficeError> {
    writer.element("p:cxnSp", &[], |writer| {
        writer.element("p:nvCxnSpPr", &[], |writer| {
            properties(page, writer, element, "Connector")?;
            writer.empty("p:cNvCxnSpPr", &[]);
            placeholder(writer, element);
            Ok::<_, OfficeError>(())
        })?;
        writer.element("p:spPr", &[], |writer| {
            shape_of(writer, element);
            line(writer, "a:ln", own(&element.stroke), ends);
        });
        Ok(())
    })
}

fn write_picture(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    element: &Element,
    picture: &Picture,
    image: &str,
) -> Result<(), OfficeError> {
    let Some(relationship) = page.picture(image)? else {
        return Ok(());
    };
    writer.element("p:pic", &[], |writer| {
        writer.element("p:nvPicPr", &[], |writer| {
            properties(page, writer, element, "Picture")?;
            writer.element("p:cNvPicPr", &[], |writer| {
                writer.empty("a:picLocks", &[("noChangeAspect", "1")]);
            });
            placeholder(writer, element);
            Ok::<_, OfficeError>(())
        })?;
        writer.element("p:blipFill", &[], |writer| {
            blip(writer, &relationship, picture.alpha);
            source(writer, picture.crop);
            stretch(writer);
        });
        writer.element("p:spPr", &[], |writer| {
            shape_of(writer, element);
            line(writer, "a:ln", own(&element.stroke), ["none"; 2]);
        });
        Ok(())
    })
}
