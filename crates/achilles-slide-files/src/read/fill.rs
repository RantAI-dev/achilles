//! Fills, line styles and what a shape takes from the styles of its theme. A function that gives
//! nothing means that the file says nothing there: the key stays absent.

use achilles_office::OfficeError;
use achilles_slide_codec::limits::{ALL_PERMILLE, MAX_ANGLE, MAX_LINE_WIDTH, MAX_STOPS, MIN_STOPS};
use yrs::Any;

use super::color::color;
use super::deck::{list, map, num, text};
use super::dropped::{EFFECTS, GRADIENTS, IMAGES, PATTERN_FILLS};
use super::theme::Theme;
use super::xml::Xml;
use super::{Part, Reader};

fn solid(color: Any) -> Any {
    map(vec![("type", text("solid")), ("color", color)])
}

fn none() -> Any {
    map(vec![("type", text("none"))])
}

/// The stops of a `gradFill`, each with its place, in the order of their places.
fn stops(gradient: &Xml) -> Vec<(i64, Any)> {
    let stops = gradient.child("gsLst").into_iter();
    let stops = stops.flat_map(|list| list.all("gs"));
    let stops = stops.filter_map(|stop| {
        let place = stop.int("pos")?.clamp(0, ALL_PERMILLE);
        Some((place, color(stop, None)?))
    });
    let mut stops: Vec<_> = stops.collect();
    stops.sort_by_key(|(place, _)| *place);
    stops
}

/// The fill that a child of `properties` sets.
pub(crate) fn fill(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    properties: &Xml,
) -> Result<Option<Any>, OfficeError> {
    for node in &properties.kids {
        return Ok(match &*node.name {
            "noFill" => Some(none()),
            "solidFill" => color(node, None).map(solid),
            "gradFill" => gradient(reader, node),
            "blipFill" => picture_fill(reader, part, node)?,
            "pattFill" => {
                reader.dropped.add(PATTERN_FILLS);
                None
            }
            _ => continue,
        });
    }
    Ok(None)
}

/// Whether the properties of a shape, a cell or a group set a fill of their own.
pub(crate) fn paints(properties: &Xml) -> bool {
    let fills = ["noFill", "solidFill", "gradFill", "blipFill", "pattFill"];
    fills.iter().any(|name| properties.child(name).is_some())
}

/// The fill of `properties`: its own, what `group` paints for an `a:grpFill`, else `otherwise`.
pub(crate) fn painted(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    properties: &Xml,
    group: Option<&Xml>,
    otherwise: Option<Any>,
) -> Result<Option<Any>, OfficeError> {
    // A gradient or a picture of a group goes over each of its objects alone, not once over the
    // group: close enough.
    if properties.child("grpFill").is_some() {
        return match group {
            Some(group) => fill(reader, part, group),
            None => Ok(None),
        };
    }
    if paints(properties) {
        fill(reader, part, properties)
    } else {
        Ok(otherwise)
    }
}

fn gradient(reader: &mut Reader<'_>, node: &Xml) -> Option<Any> {
    let stops = stops(node);
    let linear = node.child("path").is_none();
    if !linear || stops.len() > MAX_STOPS {
        reader.dropped.add(GRADIENTS);
        return None;
    }
    if stops.len() < MIN_STOPS {
        return stops.into_iter().next().map(|(_, color)| solid(color));
    }
    let angle = node.child("lin").and_then(|lin| lin.int("ang"));
    let angle = angle.unwrap_or(0).rem_euclid(MAX_ANGLE + 1);
    let stops = stops.into_iter();
    let stops = stops.map(|(place, color)| list(vec![num(place), color]));
    Some(map(vec![
        ("type", text("gradient")),
        ("angle", num(angle)),
        ("stops", list(stops.collect())),
    ]))
}

fn picture_fill(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    node: &Xml,
) -> Result<Option<Any>, OfficeError> {
    let Some(image) = reader.picture(part, node)? else {
        reader.dropped.add(IMAGES);
        return Ok(None);
    };
    let mut keys = vec![("type", text("image")), ("image", text(&image))];
    if node.child("tile").is_some() {
        keys.push(("mode", text("tile")));
    } else if sides(node.child("srcRect"), |side| side != 0)
        || sides(node.path(&["stretch", "fillRect"]), |side| side < 0)
    {
        // Both are how a picture keeps its proportions: cut, or drawn past the edges.
        keys.push(("mode", text("cover")));
    }
    if let Some(alpha) = alpha(node) {
        keys.push(("alpha", num(alpha)));
    }
    Ok(Some(map(keys)))
}

/// Whether a side of a rectangle of a `blipFill` passes `test`.
fn sides(rect: Option<&Xml>, test: fn(i64) -> bool) -> bool {
    let named = |side| rect.and_then(|rect| rect.int(side)).is_some_and(test);
    ["l", "t", "r", "b"].into_iter().any(named)
}

/// How opaque a `blipFill` draws its picture, when it says so.
pub(crate) fn alpha(blip_fill: &Xml) -> Option<i64> {
    let alpha = blip_fill.path(&["blip", "alphaModFix"])?.int("amt")?;
    Some(alpha.clamp(0, ALL_PERMILLE)).filter(|alpha| *alpha < ALL_PERMILLE)
}

/// The line style of an `a:ln`. `styled` is the colour and width that the style of the shape
/// gives a line that names none.
pub(crate) fn line(
    reader: &mut Reader<'_>,
    ln: Option<&Xml>,
    styled: Option<(Any, i64)>,
) -> Option<Any> {
    let width = ln.and_then(|ln| ln.int("w"));
    let width = width.or(styled.as_ref().map(|(_, width)| *width));
    let dash = ln.and_then(|ln| ln.child("prstDash"));
    let dash = dash.and_then(|dash| match dash.attr("val")? {
        "dash" | "sysDash" => Some("dash"),
        "lgDash" => Some("longDash"),
        "dot" | "sysDot" => Some("dot"),
        "dashDot" | "lgDashDot" | "lgDashDotDot" | "sysDashDot" | "sysDashDotDot" => {
            Some("dashDot")
        }
        _ => None,
    });
    let mut painted = None;
    for node in ln.into_iter().flat_map(|ln| &ln.kids) {
        painted = match &*node.name {
            "noFill" => return Some(none()),
            "solidFill" => color(node, None),
            // A line has one colour: that of the first stop.
            "gradFill" => {
                reader.dropped.add(GRADIENTS);
                stops(node).into_iter().next().map(|(_, c)| c)
            }
            _ => continue,
        };
        break;
    }
    let paint = painted.or(styled.map(|(color, _)| color))?;
    let mut keys = vec![
        ("type", text("solid")),
        ("color", paint),
        (
            "width",
            num(width.unwrap_or(9_525).clamp(0, MAX_LINE_WIDTH)),
        ),
    ];
    if let Some(dash) = dash {
        keys.push(("dash", text(dash)));
    }
    Some(map(keys))
}

/// What `p:style` gives a shape that sets nothing of its own.
#[derive(Default)]
pub(crate) struct Styled {
    pub(crate) fill: Option<Any>,
    pub(crate) line: Option<(Any, i64)>,
    pub(crate) font: Option<Any>,
}

impl Styled {
    pub(crate) fn of(style: Option<&Xml>, theme: &Theme) -> Self {
        let Some(style) = style else {
            return Self::default();
        };
        let reference = |name| {
            let node = style.child(name)?;
            let index = node.int("idx").unwrap_or(0);
            Some((index, color(node, None)?))
        };
        let fill = reference("fillRef").filter(|(index, _)| *index != 0 && *index != 1000);
        let line = reference("lnRef").filter(|(index, _)| *index != 0);
        Self {
            fill: fill.map(|(_, color)| solid(color)),
            line: line.map(|(index, color)| (color, theme.line_width(index))),
            font: style.child("fontRef").and_then(|node| color(node, None)),
        }
    }
}

/// Shadows, glows, reflections and 3-D, which a document has no key for.
pub(crate) fn effects(reader: &mut Reader<'_>, properties: &Xml) {
    let used = properties.kids.iter().any(|node| match &*node.name {
        "effectLst" | "effectDag" => !node.kids.is_empty(),
        "sp3d" => true,
        _ => false,
    });
    if used {
        reader.dropped.add(EFFECTS);
    }
}
