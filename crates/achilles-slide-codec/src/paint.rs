//! Fills, line styles and links.

use achilles_doc_codec::validate_url;

use crate::color::{Color, color};
use crate::ids::id;
use crate::limits::{ALL_PERMILLE, MAX_ANGLE, MAX_LINE_WIDTH, MAX_STOPS, MIN_STOPS};
use crate::value::{
    Plain, RuleError, fields, list, needed, one_of, require, text, tuple, whole_as,
};

/// How a picture fills.
pub const IMAGE_MODES: [&str; 3] = ["stretch", "cover", "tile"];
/// The dashes of a line.
pub const DASHES: [&str; 4] = ["dash", "dot", "dashDot", "longDash"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fill {
    None,
    Solid(Color),
    Gradient {
        angle: u32,
        /// Each stop with its place; the places never fall.
        stops: Vec<(u32, Color)>,
    },
    Image {
        image: String,
        mode: Option<&'static str>,
        alpha: Option<u32>,
    },
}

/// A fill by its `type`, which has exactly the keys of that type.
pub fn fill<'a, V: Plain<'a>>(value: V) -> Result<Fill, RuleError> {
    let [kind, paint, angle, stops, image, mode, alpha] = fields(
        value,
        ["type", "color", "angle", "stops", "image", "mode", "alpha"],
    )?;
    let kind = one_of(needed(kind)?, &["none", "solid", "gradient", "image"])?;
    let solid_keys = paint.is_some();
    let gradient_keys = angle.is_some() || stops.is_some();
    let image_keys = image.is_some() || mode.is_some() || alpha.is_some();
    require(!solid_keys || kind == "solid")?;
    require(!gradient_keys || kind == "gradient")?;
    require(!image_keys || kind == "image")?;
    Ok(match kind {
        "solid" => Fill::Solid(color(needed(paint)?)?),
        "gradient" => Fill::Gradient {
            angle: whole_as(needed(angle)?, 0, MAX_ANGLE)?,
            stops: gradient_stops(needed(stops)?)?,
        },
        "image" => Fill::Image {
            image: id(needed(image)?)?.to_owned(),
            mode: mode.map(|v| one_of(v, &IMAGE_MODES)).transpose()?,
            alpha: alpha.map(|v| whole_as(v, 0, ALL_PERMILLE)).transpose()?,
        },
        _ => Fill::None,
    })
}

fn gradient_stops<'a, V: Plain<'a>>(value: V) -> Result<Vec<(u32, Color)>, RuleError> {
    let mut stops: Vec<(u32, Color)> = Vec::with_capacity(MAX_STOPS);
    for stop in list(value, MIN_STOPS, MAX_STOPS)? {
        let [place, paint] = tuple::<V, 2>(stop)?;
        let place = whole_as(place, 0, ALL_PERMILLE)?;
        require(stops.last().is_none_or(|last| last.0 <= place))?;
        stops.push((place, color(paint)?));
    }
    Ok(stops)
}

/// A line style: of a stroke or of a border.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    None,
    Solid {
        color: Color,
        width: u32,
        dash: Option<&'static str>,
    },
}

/// `{"type": "none"}` or `{"type": "solid", "color", "width", "dash"?}`.
pub fn line<'a, V: Plain<'a>>(value: V) -> Result<Line, RuleError> {
    let [kind, paint, width, dash] = fields(value, ["type", "color", "width", "dash"])?;
    if one_of(needed(kind)?, &["none", "solid"])? == "none" {
        require(paint.is_none() && width.is_none() && dash.is_none())?;
        return Ok(Line::None);
    }
    Ok(Line::Solid {
        color: color(needed(paint)?)?,
        width: whole_as(needed(width)?, 0, MAX_LINE_WIDTH)?,
        dash: dash.map(|v| one_of(v, &DASHES)).transpose()?,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Link {
    Href(String),
    /// A page id.
    Page(String),
}

/// `{"href": URL}` by the URL rule of Docs, or `{"page": page id}`.
pub fn link<'a>(value: impl Plain<'a>) -> Result<Link, RuleError> {
    let [href, page] = fields(value, ["href", "page"])?;
    match (href, page) {
        (Some(href), None) => {
            let url = text(href)?;
            require(validate_url(url).is_ok())?;
            Ok(Link::Href(url.to_owned()))
        }
        (None, Some(page)) => Ok(Link::Page(id(page)?.to_owned())),
        _ => Err(RuleError::Invalid),
    }
}
