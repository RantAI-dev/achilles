//! Text bodies: paragraphs, runs and the level styles of boxes and masters. Only what the file
//! sets becomes a key; R5 gives the rest.

use achilles_office::OfficeError;
use achilles_office::ooxml::address::{Address, address};
use achilles_office::ooxml::units::Percent;
use achilles_slide_codec::Value;
use achilles_slide_codec::limits::ALL_PERMILLE;
use achilles_slide_codec::limits::{
    MAX_BODY_PARAGRAPHS, MAX_BODY_UTF16, MAX_BULLET_UTF16, MAX_FONT_SIZE, MAX_FONT_UTF16,
    MAX_LENGTH, MAX_LEVEL, MAX_LEVEL_STYLES, MAX_LINE_SPACING, MAX_LIST_START, MAX_PARAGRAPH_SPACE,
    MIN_FIT_SCALE, MIN_FONT_SIZE, MIN_LINE_SPACING,
};
use yrs::Any;

use super::color::color;
use super::deck::{Body, Keys, Paragraph, Piece, list, map, num, text};
use super::dropped::{
    ACTIONS, EQUATIONS, IMAGES, OTHER, TEXT_COLUMNS, TEXT_EFFECTS, VERTICAL_TEXT,
};
use super::xml::Xml;
use super::{Part, Reader};

/// A font as a document names it. A name that is too long is another font, so it gives nothing.
pub(crate) fn font_name(face: &str) -> Option<String> {
    if face.starts_with("+mj") {
        return Some("+major".to_owned());
    }
    if face.starts_with("+mn") {
        return Some("+minor".to_owned());
    }
    let length = face.encode_utf16().count();
    let fits = length > 0 && length <= MAX_FONT_UTF16 && !face.contains(char::is_control);
    fits.then(|| face.to_owned())
}

/// Whether any run of a `txBody` has a text.
pub(crate) fn worded(tx_body: Option<&Xml>) -> bool {
    let paragraphs = tx_body.into_iter().flat_map(|body| body.all("p"));
    let mut runs = paragraphs.flat_map(|paragraph| &paragraph.kids);
    runs.any(|run| run.child("t").is_some_and(|t| !t.text.is_empty()))
}

/// The body of a `txBody`, with one empty paragraph when it has none.
pub(crate) fn body(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    tx_body: Option<&Xml>,
) -> Result<Body, OfficeError> {
    let paragraphs = tx_body.into_iter().flat_map(|body| body.all("p"));
    let mut body = Vec::new();
    let mut units = 0_usize;
    for node in paragraphs {
        let properties = node.child("pPr");
        if properties.is_some_and(pictured) {
            reader.dropped.add(IMAGES);
        }
        let mut paragraph = Paragraph {
            attrs: attributes(properties),
            pieces: Vec::new(),
        };
        for piece in &node.kids {
            match &*piece.name {
                "br" => paragraph.pieces.push(Piece::Break),
                "fld" if piece.attr("type") == Some("slidenum") => {
                    unmarked(reader, piece.child("rPr"));
                    paragraph.pieces.push(Piece::SlideNumber);
                }
                // Another field, such as a date, stays as the text it shows.
                "r" | "fld" => {
                    let content = piece.child("t").map_or("", |t| &t.text);
                    units += content.encode_utf16().count();
                    // Before the text is copied: one run can be as long as its part.
                    if units > MAX_BODY_UTF16 {
                        return Err(OfficeError::PayloadTooLarge);
                    }
                    let marks = marks(reader, part, piece.child("rPr"));
                    push_text(&mut paragraph.pieces, content, &marks);
                    continue;
                }
                "m" => {
                    reader.dropped.add(EQUATIONS);
                    continue;
                }
                _ => continue,
            }
            units += 1;
        }
        body.push(paragraph);
        // Text is never cut: a body over a limit refuses the file.
        if body.len() > MAX_BODY_PARAGRAPHS || units > MAX_BODY_UTF16 {
            return Err(OfficeError::PayloadTooLarge);
        }
    }
    if body.is_empty() {
        body.push(Paragraph::default());
    }
    Ok(body)
}

/// A slide number of a deck holds no marks, so what its `a:rPr` sets goes away.
fn unmarked(reader: &mut Reader<'_>, run: Option<&Xml>) {
    let Some(run) = run else {
        return;
    };
    if styled_beyond_marks(run) || !text_style(run).is_empty() {
        reader.dropped.add(TEXT_EFFECTS);
    }
    if run.child("hlinkClick").is_some() {
        reader.dropped.add(ACTIONS);
    }
}

/// A line feed inside a run is a break of the line, as `a:br` is. Runs that look the same are
/// one piece of text, as the document holds them.
fn push_text(pieces: &mut Vec<Piece>, content: &str, marks: &Keys) {
    for (at, line) in content.split('\n').enumerate() {
        if at > 0 {
            pieces.push(Piece::Break);
        }
        let line = line.replace('\r', "");
        match pieces.last_mut() {
            _ if line.is_empty() => {}
            Some(Piece::Text(text, last)) if last == marks => text.push_str(&line),
            _ => pieces.push(Piece::Text(line, marks.clone())),
        }
    }
}

fn marks(reader: &mut Reader<'_>, part: &Part<'_>, run: Option<&Xml>) -> Keys {
    let Some(run) = run else {
        return Vec::new();
    };
    let toggle = |on: bool| {
        map(if on {
            Vec::new()
        } else {
            vec![("off", Any::Bool(true))]
        })
    };
    if styled_beyond_marks(run) {
        reader.dropped.add(TEXT_EFFECTS);
    }
    let mut marks = Vec::new();
    for (name, value) in text_style(run) {
        marks.push(match (name, value) {
            (_, Any::Bool(on)) => (name, toggle(on)),
            (_, value) => (name, map(vec![("value", value)])),
        });
    }
    if let Some(link) = run.child("hlinkClick").and_then(|h| link(reader, part, h)) {
        marks.push(("link", link));
    }
    marks
}

/// Whether an `a:rPr` or `a:defRPr` sets capitals, superscript, subscript or a highlight, which
/// a deck has no mark for.
fn styled_beyond_marks(run: &Xml) -> bool {
    let baseline = run.attr("baseline").and_then(|v| Percent::parse(v).ok());
    run.attr("cap").is_some_and(|cap| cap != "none")
        || baseline.is_some_and(|baseline| baseline.get() != 0)
        || run.child("highlight").is_some()
}

/// The text properties of an `a:rPr` or `a:defRPr`, as a level style holds them.
fn text_style(run: &Xml) -> Keys {
    let mut keys = Vec::new();
    if let Some(bold) = run.flag("b") {
        keys.push(("bold", Any::Bool(bold)));
    }
    if let Some(italic) = run.flag("i") {
        keys.push(("italic", Any::Bool(italic)));
    }
    if let Some(underline) = run.attr("u") {
        keys.push(("underline", Any::Bool(underline != "none")));
    }
    if let Some(strike) = run.attr("strike") {
        keys.push(("strike", Any::Bool(strike != "noStrike")));
    }
    if let Some(size) = run.int("sz") {
        keys.push(("size", num(size.clamp(MIN_FONT_SIZE, MAX_FONT_SIZE))));
    }
    if let Some(color) = run.child("solidFill").and_then(|fill| color(fill, None)) {
        keys.push(("color", color));
    }
    let face = run.child("latin").and_then(|latin| latin.attr("typeface"));
    if let Some(font) = face.and_then(font_name) {
        keys.push(("font", text(&font)));
    }
    keys
}

/// The link of an `a:hlinkClick`: to a slide of the file or to an address the URL rule takes.
pub(crate) fn link(reader: &mut Reader<'_>, part: &Part<'_>, click: &Xml) -> Option<Any> {
    let id = click.rel("id").unwrap_or_default();
    let action = click.attr("action").unwrap_or_default();
    let target = if action.starts_with("ppaction://hlinksldjump") {
        let slide = part.rels.part(id);
        slide.and_then(|slide| Some(("page", text(reader.slides.get(&slide)?))))
    } else if action.is_empty() {
        let address = part.rels.address(id);
        // The same string for every run that names it.
        let address = address.filter(|url| is_link(url));
        address.map(|url| ("href", Any::String(url)))
    } else {
        None
    };
    match target {
        Some((key, value)) => Some(map(vec![(key, value)])),
        None => {
            reader.dropped.add(ACTIONS);
            None
        }
    }
}

/// A deck gives the body of a table cell or of notes no level styles, so what one brings is lost.
pub(crate) fn lose_list_styles(reader: &mut Reader<'_>, tx_body: Option<&Xml>) {
    let styles = tx_body.and_then(|body| body.child("lstStyle"));
    if styles.is_some_and(|styles| !styles.kids.is_empty()) {
        reader.dropped.add(OTHER);
    }
}

/// The deck reads a leading `/` or `#` as a place in our application. In a file it is a path beside
/// the file or on its server, so an address counts only with a scheme.
fn is_link(url: &str) -> bool {
    // The deck keeps the address as the file spells it, so its own rule judges that spelling too.
    let entry = ("href".to_owned(), Value::Text(url.to_owned()));
    let value = Value::Map([entry].into_iter().collect());
    matches!(address(url), Address::External(_))
        && achilles_slide_codec::paint::link(&value).is_ok()
}

/// The attributes of an `a:pPr` that a paragraph and a level style share.
fn shared(properties: &Xml) -> Keys {
    let mut keys = Vec::new();
    let align = properties.attr("algn").and_then(|align| match align {
        "l" => Some("left"),
        "ctr" => Some("center"),
        "r" => Some("right"),
        "just" | "justLow" | "dist" | "thaiDist" => Some("justify"),
        _ => None,
    });
    if let Some(align) = align {
        keys.push(("align", text(align)));
    }
    bullet(properties, &mut keys);
    if let Some(indent) = properties.int("marL") {
        keys.push(("indent", num(indent.clamp(0, MAX_LENGTH))));
    }
    // A first line that hangs out to the left. One that is set in has no key.
    if let Some(first) = properties.int("indent") {
        keys.push(("hanging", num(first.saturating_neg().clamp(0, MAX_LENGTH))));
    }
    let percent = properties.path(&["lnSpc", "spcPct"]);
    let percent = percent.and_then(|spacing| Percent::parse(spacing.attr("val")?).ok());
    if let Some(spacing) = percent {
        let spacing = i64::from(spacing.get()).clamp(MIN_LINE_SPACING, MAX_LINE_SPACING);
        keys.push(("lineSpacing", num(spacing)));
    }
    for (element, key) in [("spcBef", "spaceBefore"), ("spcAft", "spaceAfter")] {
        let points = properties.path(&[element, "spcPts"]);
        if let Some(points) = points.and_then(|points| points.int("val")) {
            keys.push((key, num(points.clamp(0, MAX_PARAGRAPH_SPACE))));
        }
    }
    keys
}

/// Whether the bullet is a picture, which a deck has no place for.
fn pictured(properties: &Xml) -> bool {
    properties.child("buBlip").is_some()
}

fn bullet(properties: &Xml, keys: &mut Keys) {
    let has = |name| properties.child(name).is_some();
    if has("buNone") {
        keys.push(("list", text("none")));
    } else if let Some(sign) = properties.child("buChar").and_then(|c| c.attr("char")) {
        // The signs of a symbol font mean nothing in another one.
        let face = properties.child("buFont").and_then(|f| f.attr("typeface"));
        let symbol = face.is_some_and(|f| f.contains("Wingdings") || f == "Symbol");
        let fits = sign.encode_utf16().count() <= MAX_BULLET_UTF16;
        let fits = fits && !sign.is_empty() && !sign.contains(char::is_control);
        keys.push(("list", text("bullet")));
        keys.push(("bullet", text(if fits && !symbol { sign } else { "•" })));
    } else if let Some(number) = properties.child("buAutoNum") {
        let kind = number.attr("type").unwrap_or_default();
        let case = ["alphaLc", "alphaUc", "romanLc", "romanUc"];
        let letter = case.iter().position(|case| kind.starts_with(case));
        let dot = !kind.contains("Paren");
        let styles = [
            ["1)", "1."],
            ["a)", "a."],
            ["A)", "A."],
            ["i.", "i."],
            ["I.", "I."],
        ];
        let at = letter.map_or(0, |at| at + 1);
        let style = styles.get(at).and_then(|pair| pair.get(usize::from(dot)));
        keys.push(("list", text("number")));
        keys.push(("numbering", text(style.copied().unwrap_or("1."))));
    } else if has("buBlip") {
        keys.push(("list", text("bullet")));
    }
}

fn attributes(properties: Option<&Xml>) -> Keys {
    let Some(properties) = properties else {
        return Vec::new();
    };
    let mut keys = Vec::new();
    if let Some(level) = properties.int("lvl") {
        keys.push(("level", num(level.clamp(0, MAX_LEVEL))));
    }
    keys.extend(shared(properties));
    let start = properties.child("buAutoNum").and_then(|n| n.int("startAt"));
    if let Some(start) = start {
        keys.push(("start", num(start.clamp(1, MAX_LIST_START))));
    }
    keys
}

/// What each level of a `lstStyle`, or of another list of styles, sets.
pub(crate) fn level_keys(reader: &mut Reader<'_>, style: Option<&Xml>) -> Vec<Keys> {
    let nodes: Vec<Option<&Xml>> = (1..=MAX_LEVEL_STYLES)
        .map(|level| style.and_then(|style| style.child(&format!("lvl{level}pPr"))))
        .collect();
    if nodes.iter().flatten().any(|node| pictured(node)) {
        reader.dropped.add(IMAGES);
    }
    let mut defaults = nodes
        .iter()
        .flatten()
        .filter_map(|node| node.child("defRPr"));
    if defaults.any(styled_beyond_marks) {
        reader.dropped.add(TEXT_EFFECTS);
    }
    let keys = |node: &Xml| {
        let mut keys = shared(node);
        keys.extend(node.child("defRPr").map(text_style).unwrap_or_default());
        keys
    };
    nodes
        .into_iter()
        .map(|node| node.map(keys).unwrap_or_default())
        .collect()
}

/// Gives `keys` what of `more` it does not set.
fn complete(keys: &mut Keys, more: &[(&'static str, Any)]) {
    for (key, value) in more {
        if !keys.iter().any(|(set, _)| set == key) {
            keys.push((key, value.clone()));
        }
    }
}

/// `over` on top of `under`, level by level and key by key, and beside it what of `under` this
/// puts out of sight.
pub(crate) fn merged(over: &[Keys], under: Vec<Keys>) -> (Vec<Keys>, Vec<Keys>) {
    let both = over.iter().zip(under).map(|(over, under)| {
        let lost = |(key, value): &&(&str, Any)| over.iter().any(|(k, v)| k == key && v != value);
        let lost: Keys = under.iter().filter(lost).cloned().collect();
        let mut keys = over.clone();
        complete(&mut keys, &under);
        (keys, lost)
    });
    both.unzip()
}

/// A list of level styles as it is stored, or nothing when no level sets anything.
pub(crate) fn packed(mut levels: Vec<Keys>) -> Option<Any> {
    let set = levels.iter().rposition(|keys| !keys.is_empty())?;
    // In a file a level style holds for its level alone, while a deck repeats the last one given
    // for the levels below it. So one empty level follows the last that is set.
    levels.truncate(set + 2);
    Some(list(levels.into_iter().map(map).collect()))
}

/// The level styles of a list. `color` is what the style of the shape gives a level that names
/// none, and `under` what else a level takes where it says nothing.
pub(crate) fn levels(
    reader: &mut Reader<'_>,
    style: Option<&Xml>,
    color: Option<Any>,
    under: &[Keys],
) -> Option<Any> {
    let mut levels = level_keys(reader, style);
    for (keys, more) in levels.iter_mut().zip(under) {
        complete(keys, more);
    }
    if let Some(color) = color {
        for keys in &mut levels {
            complete(keys, &[("color", color.clone())]);
        }
    }
    packed(levels)
}

/// The `inset` of a box or a cell, when one of its four sides is set: left, top, right, bottom.
pub(crate) fn inset(properties: &Xml, names: [&str; 4]) -> Option<(&'static str, Any)> {
    if names.iter().all(|name| properties.attr(name).is_none()) {
        return None;
    }
    let usual: [i64; 4] = [91_440, 45_720, 91_440, 45_720];
    let sides = names.iter().zip(usual).map(|(name, usual)| {
        let side = properties.int(name).unwrap_or(usual);
        num(side.clamp(0, MAX_LENGTH))
    });
    Some(("inset", list(sides.collect())))
}

/// The `vAlign` that the `anchor` of a box or a cell sets.
pub(crate) fn anchor(properties: &Xml) -> Option<(&'static str, Any)> {
    let anchor = match properties.attr("anchor")? {
        "t" => "top",
        "ctr" => "middle",
        "b" => "bottom",
        _ => return None,
    };
    Some(("vAlign", text(anchor)))
}

/// The keys that the `bodyPr` of a box sets.
pub(crate) fn box_keys(reader: &mut Reader<'_>, tx_body: Option<&Xml>) -> Keys {
    let Some(properties) = tx_body.and_then(|body| body.child("bodyPr")) else {
        return Vec::new();
    };
    if properties.attr("vert").is_some_and(|vert| vert != "horz") {
        reader.dropped.add(VERTICAL_TEXT);
    }
    if properties.int("numCol").is_some_and(|columns| columns > 1) {
        reader.dropped.add(TEXT_COLUMNS);
    }
    let mut keys = Vec::new();
    keys.extend(inset(properties, ["lIns", "tIns", "rIns", "bIns"]));
    keys.extend(anchor(properties));
    if let Some(fit) = properties.child("normAutofit") {
        let part = |name, usual: i64| {
            let value = fit.attr(name).and_then(|v| Percent::parse(v).ok());
            value.map_or(usual, |v| i64::from(v.get()))
        };
        let scale = part("fontScale", ALL_PERMILLE).clamp(MIN_FIT_SCALE, ALL_PERMILLE);
        let cut = part("lnSpcReduction", 0).clamp(0, ALL_PERMILLE);
        keys.push(("fit", list(vec![num(scale), num(cut)])));
    } else if properties.child("spAutoFit").is_some() {
        keys.push(("fit", text("grow")));
    } else if properties.child("noAutofit").is_some() {
        keys.push(("fit", text("none")));
    }
    keys
}
