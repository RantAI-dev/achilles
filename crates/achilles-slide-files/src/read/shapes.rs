//! The objects of a shape tree as elements, the lowest first. Nested groups become one level, and
//! the box of each object is worked out through the groups around it.

use achilles_office::OfficeError;
use achilles_slide_codec::limits::{
    ALL_PERMILLE, MAX_ALT_UTF16, MAX_ANGLE, MAX_DECK_CELLS, MAX_LENGTH, MAX_LIVE_PAGE_ELEMENTS,
    MAX_NAME_UTF16, MIN_CROP,
};
use achilles_slide_codec::shapes::{LINES, SHAPES};

use super::deck::{Element, Keys, Table, list, num, text};
use super::dropped::{
    ACTIONS, CHARTS, CUSTOM_SHAPES, HIDDEN_OBJECTS, IMAGES, INK, MEDIA, OLE_OBJECTS, OTHER,
    SMART_ART, TABLES,
};
use super::fill::{self, Styled};
use super::table;
use super::text as body_text;
use super::xml::Xml;
use super::{Part, Reader};

const TURN: i64 = MAX_ANGLE + 1;

/// The box of an object, turned by `rot` around its middle and mirrored by the two flips.
#[derive(Clone, Copy)]
struct Frame {
    middle: [f64; 2],
    size: [f64; 2],
    rot: i64,
    flip: [bool; 2],
}

/// A group: how the boxes in it, in its own measure, stand in the measure around it.
#[derive(Clone, Copy)]
struct Group {
    outer: Frame,
    inner_at: [f64; 2],
    scale: [f64; 2],
}

fn pair(node: Option<&Xml>, names: [&str; 2]) -> Option<[f64; 2]> {
    let node = node?;
    let [x, y] = names.map(|name| node.int(name));
    Some([x? as f64, y? as f64])
}

/// The box of an `xfrm`, before any group.
fn frame(xfrm: Option<&Xml>) -> Option<Frame> {
    let xfrm = xfrm?;
    let [x, y] = pair(xfrm.child("off"), ["x", "y"])?;
    let [w, h] = pair(xfrm.child("ext"), ["cx", "cy"])?;
    Some(Frame {
        middle: [x + w / 2.0, y + h / 2.0],
        size: [w, h],
        rot: xfrm.int("rot").unwrap_or(0).rem_euclid(TURN),
        flip: ["flipH", "flipV"].map(|name| xfrm.flag(name) == Some(true)),
    })
}

impl Group {
    fn of(properties: Option<&Xml>) -> Option<Self> {
        let xfrm = properties?.child("xfrm");
        let outer = frame(xfrm)?;
        let inner_at = pair(xfrm?.child("chOff"), ["x", "y"])?;
        let [w, h] = pair(xfrm?.child("chExt"), ["cx", "cy"])?;
        let scale = |outer: f64, inner: f64| if inner == 0.0 { 1.0 } else { outer / inner };
        let [width, height] = outer.size;
        Some(Self {
            outer,
            inner_at,
            scale: [scale(width, w), scale(height, h)],
        })
    }

    fn place(&self, frame: Frame) -> Frame {
        let Self {
            outer,
            inner_at,
            scale,
        } = self;
        // A box that lies on its side is stretched the other way round.
        let quarter = (frame.rot + TURN / 8) / (TURN / 4) % 2 == 1;
        let [sx, sy] = *scale;
        let [wide, high] = if quarter { [sy, sx] } else { [sx, sy] };
        let corner = [0, 1].map(|axis| {
            let size = outer.size.get(axis).copied().unwrap_or_default();
            outer.middle.get(axis).copied().unwrap_or_default() - size / 2.0
        });
        let [left, top] = corner;
        let mut x = left + (frame.middle[0] - inner_at[0]) * sx;
        let mut y = top + (frame.middle[1] - inner_at[1]) * sy;
        let [gx, gy] = outer.middle;
        let mut rot = frame.rot;
        let mut flip = frame.flip;
        if outer.flip[0] {
            x = 2.0 * gx - x;
            flip[0] = !flip[0];
            rot = -rot;
        }
        if outer.flip[1] {
            y = 2.0 * gy - y;
            flip[1] = !flip[1];
            rot = -rot;
        }
        let angle = (outer.rot as f64 / 60_000.0).to_radians();
        let (sin, cos) = angle.sin_cos();
        let (dx, dy) = (x - gx, y - gy);
        Frame {
            middle: [gx + dx * cos - dy * sin, gy + dx * sin + dy * cos],
            size: [frame.size[0] * wide, frame.size[1] * high],
            rot: (rot + outer.rot).rem_euclid(TURN),
            flip,
        }
    }
}

/// The tree being read.
struct Walk<'a, 'p, 't, 'x> {
    reader: &'a mut Reader<'p>,
    part: &'a Part<'t>,
    /// The groups around the object, the outermost first.
    groups: Vec<Group>,
    /// The group id of the outermost group.
    group: Option<String>,
    /// The `grpSpPr` of the nearest group around that paints: what an `a:grpFill` shows.
    group_fill: Option<&'x Xml>,
    out: Vec<Element>,
    /// The cells of the tables among them.
    cells: usize,
}

/// The elements of an `spTree`.
pub(crate) fn elements(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    tree: Option<&Xml>,
) -> Result<Vec<Element>, OfficeError> {
    let mut walk = Walk {
        reader,
        part,
        groups: Vec::new(),
        group: None,
        group_fill: None,
        out: Vec::new(),
        cells: 0,
    };
    if let Some(tree) = tree {
        walk.tree(tree)?;
    }
    Ok(walk.out)
}

/// What every object says about itself.
struct Object<'x> {
    node: &'x Xml,
    nv: Option<&'x Xml>,
    placeholder: Option<(&'static str, i64)>,
}

impl<'x> Object<'x> {
    fn of(node: &'x Xml) -> Self {
        let nv = node.kids.iter().find(|kid| kid.name.starts_with("nv"));
        let ph = nv.and_then(|nv| nv.path(&["nvPr", "ph"]));
        let placeholder = ph.map(|ph| {
            let role = match ph.attr("type") {
                Some("title") => "title",
                Some("ctrTitle") => "centerTitle",
                Some("subTitle") => "subtitle",
                Some("body") => "body",
                Some("pic") => "picture",
                Some("dt") => "date",
                Some("ftr") => "footer",
                Some("sldNum") => "number",
                _ => "object",
            };
            let index = ph.int("idx").unwrap_or(0);
            (role, index.clamp(0, i64::from(u32::MAX)))
        });
        Self {
            node,
            nv,
            placeholder,
        }
    }

    fn named(&self) -> Option<&'x Xml> {
        self.nv?.child("cNvPr")
    }
}

/// Text held to the length of a name or an alternative text, without control characters.
pub(crate) fn held(value: &str, max: usize, lines: bool) -> Option<String> {
    let mut units = 0;
    let kept = value
        .chars()
        .filter(|c| !c.is_control() || (lines && *c == '\n'));
    let kept: String = kept
        .take_while(|c| {
            units += c.len_utf16();
            units <= max
        })
        .collect();
    (!kept.is_empty()).then_some(kept)
}

/// The guides of a preset shape in the order a deck stores them, when all of them are plain
/// numbers. A deck has no place for a value whose earlier ones are not given.
fn adjust(geometry: Option<&Xml>) -> Option<Vec<yrs::Any>> {
    let geometry = geometry?;
    let guides = geometry.child("avLst")?;
    let named = |name: &&str| {
        let guide = guides.all("gd").find(|g| g.attr("name") == Some(name))?;
        let value = guide.attr("fmla")?.strip_prefix("val ")?;
        let value: i64 = value.trim().parse().ok()?;
        Some(num(value.clamp(i32::MIN.into(), i32::MAX.into())))
    };
    let names = crate::adjust::names(geometry.attr("prst")?);
    let values: Vec<_> = names.iter().map_while(named).collect();
    (!values.is_empty() && values.len() == guides.all("gd").count()).then_some(values)
}

fn line_name(preset: &str) -> Option<&'static str> {
    if preset == "line" || preset == "straightConnector1" {
        return Some("straight");
    }
    LINES.iter().find(|name| **name == preset).copied()
}

fn crop(source: Option<&Xml>) -> Option<Vec<yrs::Any>> {
    let source = source?;
    let sides = ["l", "t", "r", "b"].map(|side| {
        let value = source.int(side).unwrap_or(0);
        value.clamp(MIN_CROP, ALL_PERMILLE)
    });
    let [left, top, right, bottom] = sides;
    let leaves = left + right < ALL_PERMILLE && top + bottom < ALL_PERMILLE;
    (leaves && sides != [0; 4]).then(|| sides.map(num).to_vec())
}

impl<'x> Walk<'_, '_, '_, 'x> {
    fn tree(&mut self, tree: &'x Xml) -> Result<(), OfficeError> {
        for node in &tree.kids {
            let kind = &*node.name;
            if matches!(kind, "nvGrpSpPr" | "grpSpPr" | "extLst") {
                continue;
            }
            let object = Object::of(node);
            if object.named().and_then(|n| n.flag("hidden")) == Some(true) {
                self.reader.dropped.add(HIDDEN_OBJECTS);
                continue;
            }
            match kind {
                "sp" | "cxnSp" => self.shape(&object)?,
                "pic" => self.picture(&object, node.path(&["spPr", "xfrm"]))?,
                "graphicFrame" => self.graphic(&object)?,
                "grpSp" => self.group(node)?,
                "contentPart" => self.reader.dropped.add(INK),
                _ => self.reader.dropped.add(OTHER),
            }
            if self.out.len() > MAX_LIVE_PAGE_ELEMENTS {
                return Err(OfficeError::PayloadTooLarge);
            }
        }
        Ok(())
    }

    fn group(&mut self, node: &'x Xml) -> Result<(), OfficeError> {
        let outermost = self.group.is_none();
        if outermost {
            self.group = Some(self.reader.ids.next());
        }
        // A group without a usable box leaves its objects where they say they are.
        let group = Group::of(node.child("grpSpPr"));
        let around = self.groups.len();
        self.groups.extend(group);
        let around_fill = self.group_fill;
        let painted = node.child("grpSpPr").filter(|p| fill::paints(p));
        self.group_fill = painted.or(around_fill);
        self.tree(node)?;
        self.group_fill = around_fill;
        self.groups.truncate(around);
        if outermost {
            self.group = None;
        }
        Ok(())
    }

    /// The keys every element starts with. Nothing for an object with no box that no layout can
    /// give it one.
    fn keys(&mut self, kind: &str, object: &Object<'_>, xfrm: Option<&Xml>) -> Option<Keys> {
        let mut keys = vec![("kind", text(kind))];
        // A deck has no placeholder lines.
        let placeholder = object.placeholder.filter(|_| kind != "line");
        if let Some((role, index)) = placeholder {
            keys.push(("ph", list(vec![text(role), num(index)])));
        }
        match frame(xfrm) {
            Some(own) => {
                let placed = self.groups.iter().rev();
                let mut placed = placed.fold(own, |frame, group| group.place(frame));
                let [w, h] = placed.size;
                let [x, y] = placed.middle;
                let held = |value: f64, low: i64| (value.round() as i64).clamp(low, MAX_LENGTH);
                let frame = [
                    held(x - w / 2.0, -MAX_LENGTH),
                    held(y - h / 2.0, -MAX_LENGTH),
                    held(w, 0),
                    held(h, 0),
                ];
                keys.push(("frame", list(frame.map(num).to_vec())));
                // A table is neither turned nor mirrored.
                if kind == "table" && (placed.rot != 0 || placed.flip != [false; 2]) {
                    self.reader.dropped.add(OTHER);
                    placed.rot = 0;
                    placed.flip = [false; 2];
                }
                if placed.rot != 0 {
                    keys.push(("rot", num(placed.rot)));
                }
                let flip = match placed.flip {
                    [true, true] => Some("hv"),
                    [true, false] => Some("h"),
                    [false, true] => Some("v"),
                    [false, false] => None,
                };
                if let Some(flip) = flip {
                    keys.push(("flip", text(flip)));
                }
            }
            None if placeholder.is_some() => {}
            None => {
                self.reader.dropped.add(OTHER);
                return None;
            }
        }
        if let Some(group) = &self.group {
            keys.push(("group", text(group)));
        }
        if let Some(named) = object.named() {
            let name = named.attr("name");
            if let Some(name) = name.and_then(|n| held(n, MAX_NAME_UTF16, false)) {
                keys.push(("name", text(&name)));
            }
            let alt = named.attr("descr");
            if let Some(alt) = alt.and_then(|a| held(a, MAX_ALT_UTF16, true)) {
                keys.push(("alt", text(&alt)));
            }
            match named.child("hlinkClick") {
                // Neither a line nor a table of a deck holds a link.
                Some(_) if matches!(kind, "line" | "table") => self.reader.dropped.add(ACTIONS),
                Some(click) => {
                    let link = body_text::link(self.reader, self.part, click);
                    keys.extend(link.map(|link| ("link", link)));
                }
                None => {}
            }
        }
        Some(keys)
    }

    fn push(&mut self, keys: Keys, body: Option<super::deck::Body>, table: Option<Table>) {
        let id = self.reader.ids.next();
        self.out.push(Element {
            id,
            keys,
            body,
            table,
        });
    }

    fn table(&mut self, object: &Object<'_>, node: &Xml) -> Result<(), OfficeError> {
        let Some(mut keys) = self.keys("table", object, object.node.child("xfrm")) else {
            return Ok(());
        };
        let read = table::read(self.reader, self.part, node, self.group_fill)?;
        let Some((own, table)) = read else {
            self.reader.dropped.add(TABLES);
            return Ok(());
        };
        // Before the page is counted: the tables of one page could hold a deck many times over.
        self.cells += table.cells.len();
        if self.cells > MAX_DECK_CELLS {
            return Err(OfficeError::PayloadTooLarge);
        }
        keys.extend(own);
        self.push(keys, None, Some(table));
        Ok(())
    }

    /// A shape, a text box, a line or an empty picture placeholder.
    fn shape(&mut self, object: &Object<'_>) -> Result<(), OfficeError> {
        let node = object.node;
        let properties = node.child("spPr");
        let geometry = properties.and_then(|p| p.child("prstGeom"));
        let preset = geometry.and_then(|g| g.attr("prst"));
        let free_form = properties.is_some_and(|p| p.child("custGeom").is_some());
        let tx_body = node.child("txBody");
        let line = preset.and_then(line_name);
        let line = line.or((&*node.name == "cxnSp").then_some("straight"));
        let text_box = object.nv.and_then(|nv| nv.child("cNvSpPr"));
        let text_box = text_box.and_then(|c| c.flag("txBox")) == Some(true);
        let plain = preset.is_none_or(|preset| preset == "rect");
        let worded = body_text::worded(tx_body);
        // A line of a deck holds no words, so a shape with a line's outline and words is read as
        // a free form is: a text box without the outline.
        let custom = free_form || (worded && line.is_some() && &*node.name == "sp");
        let line = line.filter(|_| !custom);
        if custom {
            self.reader.dropped.add(CUSTOM_SHAPES);
            if !worded {
                return Ok(());
            }
        }
        let kind = match object.placeholder {
            _ if line.is_some() => "line",
            _ if custom => "text",
            Some(("picture", _)) => "image",
            Some(_) if plain => "text",
            None if text_box && plain => "text",
            _ => "shape",
        };
        let xfrm = properties.and_then(|p| p.child("xfrm"));
        let Some(mut keys) = self.keys(kind, object, xfrm) else {
            return Ok(());
        };
        if let Some(properties) = properties {
            fill::effects(self.reader, properties);
        }
        let styled = Styled::of(node.child("style"), self.part.theme);
        if let (Some(properties), "text" | "shape", false) = (properties, kind, custom) {
            let group = self.group_fill;
            let fill = fill::painted(self.reader, self.part, properties, group, styled.fill)?;
            keys.extend(fill.map(|fill| ("fill", fill)));
        }
        if !custom {
            let ln = properties.and_then(|p| p.child("ln"));
            keys.extend(fill::line(self.reader, ln, styled.line).map(|line| ("stroke", line)));
        }
        match kind {
            "line" => {
                if let Some(line) = line.filter(|line| *line != "straight") {
                    keys.push(("geom", text(line)));
                }
                keys.extend(adjust(geometry).map(|values| ("adjust", list(values))));
                let ln = properties.and_then(|p| p.child("ln"));
                let ends = ["headEnd", "tailEnd"].map(|name| {
                    let kind = ln.and_then(|ln| ln.child(name)?.attr("type"));
                    let known = ["triangle", "stealth", "diamond", "oval", "arrow"];
                    known
                        .into_iter()
                        .find(|k| Some(*k) == kind)
                        .unwrap_or("none")
                });
                if ends != ["none"; 2] {
                    keys.push(("ends", list(ends.map(text).to_vec())));
                }
            }
            "shape" => {
                let known = SHAPES.iter().find(|name| Some(**name) == preset);
                keys.push(("geom", text(known.copied().unwrap_or("rect"))));
                keys.extend(adjust(geometry).map(|values| ("adjust", list(values))));
            }
            _ => {}
        }
        let body = if matches!(kind, "text" | "shape") {
            keys.extend(body_text::box_keys(self.reader, tx_body));
            let style = tx_body.and_then(|body| body.child("lstStyle"));
            let color = styled.font.filter(|_| object.placeholder.is_none());
            // These read `otherStyle` too, and PowerPoint gives them no presentation defaults.
            let apart = matches!(object.placeholder, Some(("date" | "footer" | "number", _)));
            let under = if apart { &self.part.lost[..] } else { &[] };
            keys.extend(
                body_text::levels(self.reader, style, color, under)
                    .map(|levels| ("levels", levels)),
            );
            Some(body_text::body(self.reader, self.part, tx_body)?)
        } else {
            None
        };
        self.push(keys, body, None);
        Ok(())
    }

    fn picture(&mut self, object: &Object<'_>, xfrm: Option<&Xml>) -> Result<(), OfficeError> {
        let node = object.node;
        let media = [
            "videoFile",
            "audioFile",
            "audioCd",
            "wavAudioFile",
            "quickTimeFile",
        ];
        let nv = object.nv.and_then(|nv| nv.child("nvPr"));
        if nv.is_some_and(|nv| media.iter().any(|name| nv.child(name).is_some())) {
            self.reader.dropped.add(MEDIA);
        }
        let fill = node.child("blipFill");
        let image = match fill {
            Some(fill) => self.reader.picture(self.part, fill)?,
            None => None,
        };
        if image.is_none() {
            self.reader.dropped.add(IMAGES);
            // A placeholder stays, as the empty box it then is.
            if object.placeholder.is_none() {
                return Ok(());
            }
        }
        let Some(mut keys) = self.keys("image", object, xfrm) else {
            return Ok(());
        };
        let properties = node.child("spPr");
        if let Some(properties) = properties {
            fill::effects(self.reader, properties);
        }
        let styled = Styled::of(node.child("style"), self.part.theme);
        let ln = properties.and_then(|p| p.child("ln"));
        keys.extend(fill::line(self.reader, ln, styled.line).map(|line| ("stroke", line)));
        let geometry = properties.and_then(|p| p.child("prstGeom"));
        let preset = geometry.and_then(|g| g.attr("prst"));
        let known = SHAPES.iter().find(|name| Some(**name) == preset);
        if let Some(name) = known.filter(|name| **name != "rect") {
            keys.push(("geom", text(name)));
            keys.extend(adjust(geometry).map(|values| ("adjust", list(values))));
        }
        keys.extend(image.map(|image| ("image", text(&image))));
        if let Some(fill) = fill {
            keys.extend(crop(fill.child("srcRect")).map(|crop| ("crop", list(crop))));
            keys.extend(fill::alpha(fill).map(|alpha| ("alpha", num(alpha))));
        }
        self.push(keys, None, None);
        Ok(())
    }

    /// A graphic frame: what it holds is left out, unless it brings a picture of itself.
    fn graphic(&mut self, object: &Object<'_>) -> Result<(), OfficeError> {
        let node = object.node;
        let data = node.path(&["graphic", "graphicData"]);
        let uri = data.and_then(|data| data.attr("uri")).unwrap_or_default();
        let table = data.and_then(|data| data.child("tbl"));
        if let Some(table) = table.filter(|_| uri.ends_with("/table")) {
            return self.table(object, table);
        }
        let feature = match uri.rsplit('/').next().unwrap_or_default() {
            "table" => TABLES,
            "chart" | "chartex" => CHARTS,
            "diagram" => SMART_ART,
            "ole" => OLE_OBJECTS,
            _ => OTHER,
        };
        self.reader.dropped.add(feature);
        match node.find("pic") {
            Some(picture) => {
                let shown = Object {
                    node: picture,
                    ..*object
                };
                self.picture(&shown, node.child("xfrm"))
            }
            None => Ok(()),
        }
    }
}
