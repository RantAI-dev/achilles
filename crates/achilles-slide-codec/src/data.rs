//! A deck as plain data, the form of `deck` in the shared cases: every page as it reads, with final
//! values, colours as they look where they are shown, and beside a value where it comes from. The
//! drawings behind a slide are written out under it, so this is for comparing decks; a consumer
//! walks [`Deck::drawing`].

use crate::Value;
use crate::color::{Color, ColorBase};
use crate::deck::{
    CellLook, Content, Deck, Element, Paragraph, RunContent, Slide, Source, Sourced, Table,
    TextStyle, Track,
};
use crate::defaults;
use crate::numbering::sign;
use crate::paint::{Fill, Line, Link};
use crate::props::Fit;
use crate::theme::Palette;

/// The entries of one map.
#[derive(Default)]
struct Map(Vec<(&'static str, Value)>);

impl Map {
    fn with(mut self, key: &'static str, value: impl Into<Data>) -> Self {
        self.0.push((key, value.into().0));
        self
    }

    /// The entry only when there is one.
    fn some(self, key: &'static str, value: Option<impl Into<Data>>) -> Self {
        match value {
            Some(value) => self.with(key, value),
            None => self,
        }
    }

    fn value(self) -> Value {
        let entries = self.0.into_iter();
        Value::Map(entries.map(|(k, v)| (k.to_owned(), v)).collect())
    }
}

/// What can stand in a [`Map`].
struct Data(Value);

impl From<Value> for Data {
    fn from(value: Value) -> Self {
        Self(value)
    }
}

impl From<Map> for Data {
    fn from(map: Map) -> Self {
        Self(map.value())
    }
}

impl From<bool> for Data {
    fn from(flag: bool) -> Self {
        Self(Value::Bool(flag))
    }
}

impl From<&str> for Data {
    fn from(text: &str) -> Self {
        Self(Value::Text(text.to_owned()))
    }
}

impl From<&String> for Data {
    fn from(text: &String) -> Self {
        text.as_str().into()
    }
}

impl From<u32> for Data {
    fn from(number: u32) -> Self {
        Self(Value::Number(f64::from(number)))
    }
}

impl From<i64> for Data {
    fn from(number: i64) -> Self {
        // A length or a place in a list: far inside the numbers a float holds exactly.
        Self(Value::Number(number as f64))
    }
}

impl From<usize> for Data {
    fn from(number: usize) -> Self {
        (number as i64).into()
    }
}

impl<T: Into<Data>> From<Vec<T>> for Data {
    fn from(items: Vec<T>) -> Self {
        Self(Value::List(
            items.into_iter().map(|item| item.into().0).collect(),
        ))
    }
}

impl<T: Into<Data>, const N: usize> From<[T; N]> for Data {
    fn from(items: [T; N]) -> Self {
        Vec::from(items).into()
    }
}

/// `[value, from]`.
fn from<T>(sourced: &Sourced<T>, write: impl FnOnce(&T) -> Data) -> Vec<Data> {
    let from = match sourced.from {
        Source::Own => "own",
        Source::Layout => "layout",
        Source::Master => "master",
        Source::Default => "default",
    };
    vec![write(&sourced.value), from.into()]
}

fn null() -> Data {
    Data(Value::Null)
}

/// Where the things of one page are shown.
struct View<'d> {
    deck: &'d Deck,
    palette: Palette,
    /// The notes are not on the slide, and the rules name no colour map for them: their colours
    /// stay as stored.
    stored: bool,
    /// What a `slideNumber` shows (R13): the place of the slide, or `#` on a page shown alone.
    number: &'d str,
}

impl View<'_> {
    fn color(&self, color: &Color) -> Data {
        if self.stored {
            let base = match &color.base {
                ColorBase::Rgb(hex) => hex.as_str(),
                ColorBase::Theme(name) => name,
            };
            let changes = Map::default()
                .with("c", base)
                .some("tint", color.tint)
                .some("shade", color.shade)
                .some("alpha", color.alpha)
                .some("mod", color.lum_mod)
                .some("off", color.lum_off.map(i64::from));
            return changes.into();
        }
        let Some(found) = self.palette.resolve(color) else {
            return null();
        };
        let [red, green, blue] = found.rgb;
        let rgb = format!("#{red:02X}{green:02X}{blue:02X}");
        let color = Map::default().with("rgb", &rgb);
        color.with("alpha", found.alpha).into()
    }

    /// The id when `images` has it, else nothing: an empty box.
    fn image(&self, id: Option<&String>) -> Data {
        let found = id.filter(|id| self.deck.images.contains_key(*id));
        found.map_or_else(null, Data::from)
    }

    fn fill(&self, fill: &Fill) -> Data {
        let map = |kind: &str| Map::default().with("type", kind);
        match fill {
            Fill::None => map("none").into(),
            Fill::Solid(color) => map("solid").with("color", self.color(color)).into(),
            Fill::Gradient { angle, stops } => {
                let stops = stops
                    .iter()
                    .map(|(place, color)| vec![Data::from(*place), self.color(color)]);
                let gradient = map("gradient").with("angle", *angle);
                gradient.with("stops", stops.collect::<Vec<_>>()).into()
            }
            Fill::Image { image, mode, alpha } => map("image")
                .with("image", self.image(Some(image)))
                .with("mode", mode.unwrap_or(defaults::IMAGE_MODE))
                .with("alpha", alpha.unwrap_or(defaults::ALPHA))
                .into(),
        }
    }

    fn line(&self, line: &Line) -> Data {
        match line {
            Line::None => Map::default().with("type", "none").into(),
            Line::Solid { color, width, dash } => Map::default()
                .with("type", "solid")
                .with("color", self.color(color))
                .with("width", *width)
                .with("dash", dash.unwrap_or("solid"))
                .into(),
        }
    }

    fn style(&self, map: Map, style: &TextStyle) -> Map {
        map.with("size", from(&style.size, |v| (*v).into()))
            .with("font", from(&style.font, |v| v.into()))
            .with("color", from(&style.color, |v| self.color(v)))
            .with("bold", from(&style.bold, |v| (*v).into()))
            .with("italic", from(&style.italic, |v| (*v).into()))
            .with("underline", from(&style.underline, |v| (*v).into()))
            .with("strike", from(&style.strike, |v| (*v).into()))
    }

    fn body(&self, body: &[Paragraph]) -> Data {
        let paragraphs: Vec<Data> = body.iter().map(|p| self.paragraph(p)).collect();
        paragraphs.into()
    }

    fn paragraph(&self, paragraph: &Paragraph) -> Data {
        let layout = &paragraph.layout;
        let map = Map::default()
            .with("level", u32::from(paragraph.level))
            .some("start", paragraph.start.map(u32::from))
            .with("align", from(&layout.align, |v| (*v).into()))
            .with("list", from(&layout.list, |v| (*v).into()))
            .with("bullet", from(&layout.bullet, |v| v.into()))
            .with("numbering", from(&layout.numbering, |v| (*v).into()))
            .with("indent", from(&layout.indent, |v| (*v).into()))
            .with("hanging", from(&layout.hanging, |v| (*v).into()))
            .with("lineSpacing", from(&layout.line_spacing, |v| (*v).into()))
            .with("spaceBefore", from(&layout.space_before, |v| (*v).into()))
            .with("spaceAfter", from(&layout.space_after, |v| (*v).into()));
        let number = paragraph.number;
        let signed = number.map(|number| sign(number, layout.numbering.value));
        let runs = paragraph.runs.iter().map(|run| {
            let content = match &run.content {
                RunContent::Text(text) => Map::default().with("text", text),
                RunContent::Break => Map::default().with("break", true),
                RunContent::SlideNumber => Map::default().with("slideNumber", self.number),
            };
            let link = run.link.as_ref().map(link);
            self.style(content, &run.style).some("link", link)
        });
        self.style(map, &paragraph.style)
            .some("sign", signed.as_ref())
            .with("runs", runs.collect::<Vec<_>>())
            .into()
    }

    fn element(&self, element: &Element) -> Map {
        let kind = element.content.kind();
        let has = |key| crate::keys::element_key(kind, key).is_some();
        let ph = element.placeholder;
        let ph = ph.map(|(role, index)| vec![Data::from(role), index.into()]);
        let mut map = Map::default()
            .with("id", &element.id)
            .with("kind", kind_name(&element.content))
            .some("ph", ph)
            .some("group", element.group.as_ref())
            .some("name", element.name.as_ref())
            .some("alt", element.alt.as_ref())
            .some("link", element.link.as_ref().map(link))
            .with("frame", from(&element.frame, |v| (*v).into()));
        if has("rot") {
            map = map
                .with("rot", from(&element.rot, |v| (*v).into()))
                .with("flip", from(&element.flip, |v| v.unwrap_or("none").into()));
        }
        if has("fill") {
            map = map.with("fill", from(&element.fill, |v| self.fill(v)));
        }
        if has("stroke") {
            map = map.with("stroke", from(&element.stroke, |v| self.line(v)));
        }
        if has("geom") {
            let adjust = from(&element.adjust, |v| match v {
                Some(numbers) => {
                    let numbers = numbers.iter().map(|&n| i64::from(n));
                    numbers.collect::<Vec<_>>().into()
                }
                None => null(),
            });
            map = map
                .with("geom", from(&element.geom, |v| v.into()))
                .with("adjust", adjust);
        }
        if has("inset") {
            let fit = from(&element.fit, |fit| match fit {
                Fit::None => "none".into(),
                Fit::Grow => "grow".into(),
                Fit::Shrink {
                    font_scale,
                    space_cut,
                } => [*font_scale, *space_cut].into(),
            });
            map = map
                .with("inset", from(&element.inset, |v| (*v).into()))
                .with("vAlign", from(&element.v_align, |v| (*v).into()))
                .with("fit", fit);
        }
        match &element.content {
            Content::Text(body) | Content::Shape(body) => map.with("body", self.body(body)),
            Content::Line { ends } => map.with("ends", *ends),
            Content::Image(picture) => map
                .with("image", self.image(picture.image.as_ref()))
                .with("crop", picture.crop)
                .with("alpha", picture.alpha),
            Content::Table(table) => self.table(map, table),
        }
    }

    fn table(&self, map: Map, table: &Table) -> Map {
        let tracks = |tracks: &[Track]| -> Vec<Map> {
            let track = |t: &Track| Map::default().with("id", &t.id).with("size", t.size);
            tracks.iter().map(track).collect()
        };
        let merges = table.merges.iter().map(|merge| {
            Map::default()
                .with("row", merge.row)
                .with("col", merge.col)
                .with("rows", merge.rows)
                .with("cols", merge.cols)
        });
        let cells = table.cells.iter().map(|cell| {
            let place = Map::default()
                .with("row", cell.row)
                .with("col", cell.col)
                .with("covered", cell.covered);
            self.look(place, &cell.look)
        });
        map.with("headerRow", table.header_row)
            .with("rows", tracks(&table.rows))
            .with("cols", tracks(&table.cols))
            .with("merges", merges.collect::<Vec<_>>())
            .with("cells", cells.collect::<Vec<_>>())
            .with("blank", self.look(Map::default(), &table.blank))
    }

    fn look(&self, map: Map, look: &CellLook) -> Map {
        let [top, right, bottom, left] = &look.borders;
        let borders = [
            ("borderTop", top),
            ("borderRight", right),
            ("borderBottom", bottom),
            ("borderLeft", left),
        ];
        let map = map.with("fill", from(&look.fill, |v| self.fill(v)));
        let map = borders.into_iter().fold(map, |map, (key, border)| {
            map.with(key, from(border, |v| self.line(v)))
        });
        map.with("vAlign", from(&look.v_align, |v| (*v).into()))
            .with("inset", from(&look.inset, |v| (*v).into()))
            .with("body", self.body(&look.body))
    }
}

fn kind_name(content: &Content) -> &'static str {
    match content {
        Content::Text(_) => "text",
        Content::Shape(_) => "shape",
        Content::Line { .. } => "line",
        Content::Image(_) => "image",
        Content::Table(_) => "table",
    }
}

fn link(link: &Link) -> Map {
    match link {
        Link::Href(url) => Map::default().with("href", url),
        Link::Page(page) => Map::default().with("page", page),
    }
}

/// What every page writes first.
fn page(view: &View<'_>, page: &crate::deck::Page) -> Map {
    let elements = page.elements.iter().map(|element| view.element(element));
    Map::default()
        .with("id", &page.id)
        .some("name", page.name.as_ref())
        .some("deleted", page.deleted.then_some(true))
        .with("bg", from(&page.bg, |v| view.fill(v)))
        .with("elements", elements.collect::<Vec<_>>())
}

impl Deck {
    /// The whole deck as maps, lists and plain values. `skipped` is not part of it.
    #[must_use]
    pub fn data(&self) -> Value {
        let view = |palette| View {
            deck: self,
            palette,
            stored: false,
            number: "#",
        };
        let id_of = |found: Option<&crate::deck::Page>| -> Data {
            found.map_or_else(null, |page| (&page.id).into())
        };
        let masters = self.masters.iter().map(|master| {
            let fonts = master.fonts.as_ref().map(|fonts| {
                Map::default()
                    .with("major", &fonts.major)
                    .with("minor", &fonts.minor)
            });
            let view = view(self.master_palette(master));
            page(&view, &master.page).with("fonts", fonts.map_or_else(null, Data::from))
        });
        let master_of = |at: Option<usize>| at.and_then(|at| self.masters.get(at));
        let layouts = self.layouts.iter().map(|layout| {
            let view = view(self.layout_palette(layout));
            let master = master_of(layout.master).map(|master| &master.page);
            page(&view, &layout.page)
                .with("master", id_of(master))
                .with("hideParent", layout.hide_parent)
        });
        let slides = (1..).zip(&self.slides).map(|(place, slide): (usize, _)| {
            let number = place.to_string();
            self.slide_data(slide, &number)
        });
        let images = self.images.iter().map(|(id, image)| {
            let entry = Map::default()
                .with("src", &image.src)
                .with("width", image.width)
                .with("height", image.height);
            (id.clone(), entry.value())
        });
        let entries = [
            ("size", Data::from(self.size).0),
            ("images", Value::Map(images.collect())),
            ("masters", Data::from(masters.collect::<Vec<_>>()).0),
            ("layouts", Data::from(layouts.collect::<Vec<_>>()).0),
            ("slides", Data::from(slides.collect::<Vec<_>>()).0),
        ];
        Map(entries.into()).value()
    }

    fn slide_data(&self, slide: &Slide, number: &str) -> Map {
        let mut view = View {
            deck: self,
            palette: self.slide_palette(slide),
            stored: false,
            number,
        };
        let layout = slide.layout.and_then(|at| self.layouts.get(at));
        let master = slide.master.and_then(|at| self.masters.get(at));
        let id_of = |page: Option<&String>| page.map_or_else(null, Data::from);
        let under = self
            .drawing(slide)
            .filter(|(of, _)| of.id != slide.page.id)
            .map(|(of, element)| view.element(element).with("page", &of.id));
        let under: Vec<Map> = under.collect();
        let transition = Map::default()
            .with("type", slide.transition.kind)
            .with("ms", slide.transition.ms);
        let map = page(&view, &slide.page)
            .with("layout", id_of(layout.map(|l| &l.page.id)))
            .with("master", id_of(master.map(|m| &m.page.id)))
            .with("hidden", slide.hidden)
            .with("hideParent", slide.hide_parent)
            .with("transition", transition)
            .with("under", under);
        view.stored = true;
        map.with("notes", view.body(&slide.notes))
    }
}
