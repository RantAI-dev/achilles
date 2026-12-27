//! Text bodies and level styles. A value stands on a paragraph or a run only where the thing
//! itself set it and its own level styles do not already say it.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_out::XmlWriter;
use achilles_slide_codec::deck::{Paragraph, Run, RunContent, Source, Sourced, TextStyle};
use achilles_slide_codec::paint::Link;
use achilles_slide_codec::text::TextProps;

use super::paint::solid;
use super::refs::PageRefs;
use super::xml::Attributes;

/// The id PowerPoint gives its slide number field.
const SLIDE_NUMBER_FIELD: &str = "{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}";

const LEVELS: [&str; 9] = [
    "a:lvl1pPr",
    "a:lvl2pPr",
    "a:lvl3pPr",
    "a:lvl4pPr",
    "a:lvl5pPr",
    "a:lvl6pPr",
    "a:lvl7pPr",
    "a:lvl8pPr",
    "a:lvl9pPr",
];

/// The style of a level: the last one stands for those after it (R5).
fn at(levels: &[TextProps], level: usize) -> Option<&TextProps> {
    levels.get(level.min(levels.len().checked_sub(1)?))
}

/// A sign or number before a paragraph.
#[derive(Clone, Copy, PartialEq)]
enum Sign<'a> {
    None,
    Bullet(&'a str),
    Number(&'a str),
}

impl<'a> Sign<'a> {
    fn of(list: &str, bullet: &'a str, numbering: &'a str) -> Self {
        match list {
            "bullet" => Self::Bullet(bullet),
            "number" => Self::Number(numbering),
            _ => Self::None,
        }
    }

    fn of_level(props: &'a TextProps) -> Option<Self> {
        let bullet = props.bullet.as_deref().unwrap_or("•");
        Some(Self::of(
            props.list?,
            bullet,
            props.numbering.unwrap_or("1."),
        ))
    }

    fn write(&self, writer: &mut XmlWriter, start: Option<u16>) {
        match self {
            Self::None => writer.empty("a:buNone", &[]),
            Self::Bullet(sign) => writer.empty("a:buChar", &[("char", sign)]),
            Self::Number(numbering) => {
                let kind = match *numbering {
                    "1)" => "arabicParenR",
                    "a." => "alphaLcPeriod",
                    "a)" => "alphaLcParenR",
                    "A." => "alphaUcPeriod",
                    "A)" => "alphaUcParenR",
                    "i." => "romanLcPeriod",
                    "I." => "romanUcPeriod",
                    _ => "arabicPeriod",
                };
                let attributes = Attributes::new().with("type", kind);
                attributes
                    .maybe("startAt", start)
                    .empty(writer, "a:buAutoNum");
            }
        }
    }
}

/// The spacing of a paragraph: its line spacing and the room before and after it.
fn spacing(writer: &mut XmlWriter, [line, before, after]: [Option<u32>; 3]) {
    let parts = [
        ("a:lnSpc", "a:spcPct", line),
        ("a:spcBef", "a:spcPts", before),
        ("a:spcAft", "a:spcPts", after),
    ];
    for (name, unit, value) in parts {
        if let Some(value) = value {
            writer.element(name, &[], |writer| {
                Attributes::new().with("val", value).empty(writer, unit);
            });
        }
    }
}

fn margins(indent: Option<u32>, hanging: Option<u32>, align: Option<&str>) -> Attributes {
    let align = align.map(|align| match align {
        "center" => "ctr",
        "right" => "r",
        "justify" => "just",
        _ => "l",
    });
    Attributes::new()
        .maybe("marL", indent)
        .maybe("indent", hanging.map(|hanging| -i64::from(hanging)))
        .maybe("algn", align)
}

/// The properties of a run or a level style, as far as they are given.
struct Look<'a> {
    attributes: Attributes,
    color: Option<&'a achilles_slide_codec::color::Color>,
    font: Option<&'a str>,
}

impl<'a> Look<'a> {
    fn new(
        size: Option<u32>,
        toggles: [Option<bool>; 4],
        color: Option<&'a achilles_slide_codec::color::Color>,
        font: Option<&'a str>,
    ) -> Self {
        let [bold, italic, underline, strike] = toggles;
        let attributes = Attributes::new()
            .maybe("sz", size)
            .maybe("b", bold.map(u8::from))
            .maybe("i", italic.map(u8::from))
            .maybe("u", underline.map(|on| if on { "sng" } else { "none" }))
            .maybe(
                "strike",
                strike.map(|on| if on { "sngStrike" } else { "noStrike" }),
            );
        let font = font.map(|font| match font {
            "+major" => "+mj-lt",
            "+minor" => "+mn-lt",
            other => other,
        });
        Self {
            attributes,
            color,
            font,
        }
    }

    fn level(props: &'a TextProps) -> Self {
        let toggles = [props.bold, props.italic, props.underline, props.strike];
        let font = props.font.as_deref();
        Self::new(props.size, toggles, props.color.as_ref(), font)
    }

    /// What `style` sets itself and `level` does not say.
    fn own(style: &'a TextStyle, level: Option<&TextProps>) -> Self {
        fn kept<'a, T: PartialEq>(value: &'a Sourced<T>, level: Option<&T>) -> Option<&'a T> {
            let set = value.from == Source::Own && level != Some(&value.value);
            set.then_some(&value.value)
        }
        let toggle = |value, level| kept(value, level).copied();
        let toggles = [
            toggle(&style.bold, level.and_then(|l| l.bold.as_ref())),
            toggle(&style.italic, level.and_then(|l| l.italic.as_ref())),
            toggle(&style.underline, level.and_then(|l| l.underline.as_ref())),
            toggle(&style.strike, level.and_then(|l| l.strike.as_ref())),
        ];
        let font = kept(&style.font, level.and_then(|l| l.font.as_ref()));
        Self::new(
            kept(&style.size, level.and_then(|l| l.size.as_ref())).copied(),
            toggles,
            kept(&style.color, level.and_then(|l| l.color.as_ref())),
            font.map(String::as_str),
        )
    }

    fn is_empty(&self) -> bool {
        self.attributes.is_empty() && self.color.is_none() && self.font.is_none()
    }

    fn write(
        &self,
        writer: &mut XmlWriter,
        name: &'static str,
        click: Option<&(String, Option<&'static str>)>,
    ) {
        if self.is_empty() && click.is_none() {
            return;
        }
        self.attributes.element(writer, name, |writer| {
            if let Some(color) = self.color {
                solid(writer, color);
            }
            if let Some(font) = self.font {
                writer.empty("a:latin", &[("typeface", font)]);
            }
            if let Some(click) = click {
                hyperlink(writer, click);
            }
        });
    }
}

pub(super) fn hyperlink(writer: &mut XmlWriter, (id, action): &(String, Option<&'static str>)) {
    let attributes = Attributes::new().with("r:id", id);
    attributes
        .maybe("action", *action)
        .empty(writer, "a:hlinkClick");
}

/// `a:lvl1pPr` to `a:lvl9pPr` of a list of level styles; nothing for an empty one.
pub(super) fn level_styles(writer: &mut XmlWriter, levels: &[TextProps]) {
    for (level, name) in LEVELS.into_iter().enumerate() {
        let Some(props) = at(levels, level) else {
            return;
        };
        let attributes = margins(props.indent, props.hanging, props.align);
        attributes.element(writer, name, |writer| {
            let gaps = [props.line_spacing, props.space_before, props.space_after];
            spacing(writer, gaps);
            if let Some(sign) = Sign::of_level(props) {
                sign.write(writer, None);
            }
            Look::level(props).write(writer, "a:defRPr", None);
        });
    }
}

/// The paragraphs of a body whose own level styles are `levels`.
pub(super) fn paragraphs(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    levels: &[TextProps],
    paragraphs: &[Paragraph],
) -> Result<(), OfficeError> {
    for paragraph in paragraphs {
        let level = at(levels, usize::from(paragraph.level));
        writer.element("a:p", &[], |writer| {
            paragraph_properties(writer, paragraph, level);
            for run in &paragraph.runs {
                write_run(page, writer, run, level)?;
            }
            Ok::<_, OfficeError>(())
        })?;
    }
    Ok(())
}

fn paragraph_properties(writer: &mut XmlWriter, paragraph: &Paragraph, level: Option<&TextProps>) {
    fn kept<T: Copy + PartialEq>(value: Sourced<T>, level: Option<T>) -> Option<T> {
        let set = value.from == Source::Own && level != Some(value.value);
        set.then_some(value.value)
    }
    let style = &paragraph.layout;
    let attributes = margins(
        kept(style.indent, level.and_then(|l| l.indent)),
        kept(style.hanging, level.and_then(|l| l.hanging)),
        kept(style.align, level.and_then(|l| l.align)),
    )
    .maybe("lvl", (paragraph.level > 0).then_some(paragraph.level));
    let gaps = [
        kept(style.line_spacing, level.and_then(|l| l.line_spacing)),
        kept(style.space_before, level.and_then(|l| l.space_before)),
        kept(style.space_after, level.and_then(|l| l.space_after)),
    ];
    let (bullet, numbering) = (&style.bullet, &style.numbering);
    let sign = Sign::of(style.list.value, &bullet.value, numbering.value);
    let own = style.list.from == Source::Own
        || match sign {
            Sign::None => false,
            Sign::Bullet(_) => bullet.from == Source::Own,
            Sign::Number(_) => numbering.from == Source::Own,
        };
    let start = paragraph.start.filter(|_| matches!(sign, Sign::Number(_)));
    let differs = own && level.and_then(Sign::of_level) != Some(sign);
    let sign = (start.is_some() || differs).then_some(sign);
    if attributes.is_empty() && sign.is_none() && gaps.iter().all(Option::is_none) {
        return;
    }
    attributes.element(writer, "a:pPr", |writer| {
        spacing(writer, gaps);
        if let Some(sign) = sign {
            sign.write(writer, start);
        }
    });
}

fn write_run(
    page: &mut PageRefs<'_, '_>,
    writer: &mut XmlWriter,
    run: &Run,
    level: Option<&TextProps>,
) -> Result<(), OfficeError> {
    let look = Look::own(&run.style, level);
    let click = run.link.as_ref().map(|link: &Link| page.hyperlink(link));
    let click = click.transpose()?.flatten();
    match &run.content {
        RunContent::Text(text) => {
            // A newline in a run is a break to the person who sees the slide.
            let text = text.replace("\r\n", "\n");
            for (at, piece) in text.split(['\n', '\r']).enumerate() {
                if at > 0 {
                    line_break(writer, &look);
                }
                if !piece.is_empty() {
                    writer.element("a:r", &[], |writer| {
                        look.write(writer, "a:rPr", click.as_ref());
                        writer.text_element("a:t", &[], piece);
                    });
                }
            }
        }
        RunContent::Break => line_break(writer, &look),
        RunContent::SlideNumber => {
            let field = [("id", SLIDE_NUMBER_FIELD), ("type", "slidenum")];
            writer.element("a:fld", &field, |writer| {
                look.write(writer, "a:rPr", click.as_ref());
                writer.text_element("a:t", &[], &page.number);
            });
        }
    }
    Ok(())
}

fn line_break(writer: &mut XmlWriter, look: &Look<'_>) {
    writer.element("a:br", &[], |writer| look.write(writer, "a:rPr", None));
}
