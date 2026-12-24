//! The cell formats of a workbook as the style table of a sheet document.

use std::borrow::Cow;
use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{
    MAX_FONT_LEN, MAX_FONT_SIZE, MAX_NUM_FMT_LEN, MAX_STYLES, MIN_FONT_SIZE,
};
use achilles_sheet_codec::{Border, Edge, Style, rules};
use ironcalc::base::number_format::get_num_fmt;
use ironcalc::base::types::{
    Border as XlsxBorder, BorderStyle, CellXfs, Color, Font, HorizontalAlignment,
    VerticalAlignment, Workbook,
};

use crate::left_out::LeftOut;
use crate::new_sheet::{base36, within};

/// The styles used so far, each once, by the cell format that first asked for it.
pub(crate) struct Styles<'a> {
    book: &'a Workbook,
    /// The format of a cell without one: what it has is no style of its own.
    plain: Option<&'a Font>,
    of_format: HashMap<i32, Option<String>>,
    /// The formats the file defines, by their id: looked up by number.
    formats: HashMap<i32, NumberFormat>,
    ids: HashMap<String, String>,
    pub(crate) table: std::collections::BTreeMap<String, Style>,
}

/// What a number format is to a cell that has it.
#[derive(Clone)]
struct NumberFormat {
    /// The code, `None` for the general one and for one longer than a style holds.
    code: Option<String>,
    too_long: bool,
    /// Whether it shows a day.
    dated: bool,
}

impl NumberFormat {
    fn of(code: &str) -> Self {
        let shown = !code.is_empty() && !code.eq_ignore_ascii_case("general");
        let too_long = shown && code.chars().count() > MAX_NUM_FMT_LEN;
        Self {
            code: (shown && !too_long).then(|| code.to_owned()),
            too_long,
            dated: shown && is_date(code),
        }
    }
}

impl<'a> Styles<'a> {
    pub(crate) fn new(book: &'a Workbook) -> Self {
        let plain = book.styles.cell_xfs.first();
        let mut formats = HashMap::new();
        for defined in &book.styles.num_fmts {
            // As in the file, the first of an id counts.
            formats
                .entry(defined.num_fmt_id)
                .or_insert_with(|| NumberFormat::of(&defined.format_code));
        }
        Self {
            formats,
            book,
            plain: plain.and_then(|xf| at(&book.styles.fonts, xf.font_id)),
            of_format: HashMap::new(),
            ids: HashMap::new(),
            table: std::collections::BTreeMap::new(),
        }
    }

    /// The number format of the cell format `format`, `None` for a number that names none.
    fn number_format(&self, format: i32) -> Option<Cow<'_, NumberFormat>> {
        let id = at(&self.book.styles.cell_xfs, format)?.num_fmt_id;
        if let Some(defined) = self.formats.get(&id) {
            return Some(Cow::Borrowed(defined));
        }
        let built_in = match id {
            // The built-in date formats of the East Asian locales, which have no code on file.
            32 | 33 => "h:mm".to_owned(),
            27..=36 | 50..=58 => "yyyy-mm-dd".to_owned(),
            0.. => get_num_fmt(id, &[]),
            _ => return None,
        };
        Some(Cow::Owned(NumberFormat::of(&built_in)))
    }

    /// The id of the plain style, by which a cell undoes the style of its row or column.
    pub(crate) fn plain_id(&mut self) -> Result<String, OfficeError> {
        self.add(Style::default())
    }

    /// Whether a number with the cell format `format` is a day.
    pub(crate) fn is_dated(&self, format: i32) -> bool {
        self.number_format(format).is_some_and(|one| one.dated)
    }

    /// The id of the style of the cell format `format`, `None` when it is the plain one.
    pub(crate) fn id(
        &mut self,
        format: i32,
        dropped: &mut LeftOut,
    ) -> Result<Option<String>, OfficeError> {
        if let Some(id) = self.of_format.get(&format) {
            return Ok(id.clone());
        }
        let style =
            at(&self.book.styles.cell_xfs, format).map(|xf| self.style(xf, format, dropped));
        let id = match style {
            Some(style) if style != Style::default() => Some(self.add(style)?),
            _ => None,
        };
        self.of_format.insert(format, id.clone());
        Ok(id)
    }

    /// The id of `style` in the table, which holds each once.
    fn add(&mut self, style: Style) -> Result<String, OfficeError> {
        // A style has floats, so its text is what tells two apart.
        let key = format!("{style:?}");
        if let Some(id) = self.ids.get(&key) {
            return Ok(id.clone());
        }
        within(self.ids.len() + 1, MAX_STYLES)?;
        let number = u32::try_from(self.ids.len() + 1).unwrap_or(u32::MAX);
        let id = format!("t{}", base36(number));
        self.ids.insert(key, id.clone());
        self.table.insert(id.clone(), style);
        Ok(id)
    }

    fn style(&self, xf: &CellXfs, format: i32, dropped: &mut LeftOut) -> Style {
        let mut style = Style::default();
        if let Some(found) = self.number_format(format) {
            style.num_fmt.clone_from(&found.code);
            dropped.add("styles", u64::from(found.too_long));
        }
        if let Some(font) = at(&self.book.styles.fonts, xf.font_id) {
            self.font(&mut style, font);
        }
        if let Some(fill) = at(&self.book.styles.fills, xf.fill_id) {
            style.fill = self.color(&fill.color);
        }
        if let Some(alignment) = &xf.alignment {
            style.wrap = alignment.wrap_text;
            style.align = match alignment.horizontal {
                HorizontalAlignment::Left => Some("left"),
                HorizontalAlignment::Center | HorizontalAlignment::CenterContinuous => {
                    Some("center")
                }
                HorizontalAlignment::Right => Some("right"),
                HorizontalAlignment::Justify => Some("justify"),
                _ => None,
            }
            .map(str::to_owned);
            // Bottom is what a cell without one has.
            style.v_align = match alignment.vertical {
                VerticalAlignment::Top => Some("top"),
                VerticalAlignment::Center => Some("middle"),
                _ => None,
            }
            .map(str::to_owned);
        }
        style.border = at(&self.book.styles.borders, xf.border_id)
            .and_then(|border| self.border(border, dropped));
        style
    }

    fn font(&self, style: &mut Style, font: &Font) {
        style.bold = font.b;
        style.italic = font.i;
        style.underline = font.u;
        style.strike = font.strike;
        let plain = self.plain;
        if plain.is_none_or(|plain| plain.sz != font.sz) {
            let size = f64::from(font.sz);
            style.size = (MIN_FONT_SIZE..=MAX_FONT_SIZE)
                .contains(&size)
                .then_some(size);
        }
        let named = !font.name.is_empty() && font.name.chars().count() <= MAX_FONT_LEN;
        if named && plain.is_none_or(|plain| plain.name != font.name) {
            style.font = Some(font.name.clone());
        }
        // The text colour of the theme is the colour text has anyway.
        let themed = matches!(&font.color, Color::Theme(1, tint) if *tint == 0.0);
        if !themed && plain.is_none_or(|plain| plain.color != font.color) {
            style.color = self.color(&font.color);
        }
    }

    pub(crate) fn color(&self, color: &Color) -> Option<String> {
        let text = color.to_rgb(&self.book.theme);
        rules::color(&text).is_ok().then_some(text)
    }

    fn border(&self, border: &XlsxBorder, dropped: &mut LeftOut) -> Option<Border> {
        if border.diagonal.is_some() {
            dropped.add("styles", 1);
        }
        let edge = |item: &Option<ironcalc::base::types::BorderItem>| {
            let item = item.as_ref()?;
            let style = match item.style {
                BorderStyle::Thin => "thin",
                BorderStyle::Medium => "medium",
                BorderStyle::Thick => "thick",
                BorderStyle::Double => "double",
                BorderStyle::Dotted => "dotted",
                _ => "dashed",
            };
            Some(Edge {
                style: style.to_owned(),
                color: self.color(&item.color),
            })
        };
        let border = Border {
            top: edge(&border.top),
            right: edge(&border.right),
            bottom: edge(&border.bottom),
            left: edge(&border.left),
        };
        (border != Border::default()).then_some(border)
    }
}

/// The item a file's number names, `None` for a number it has nothing for.
fn at<T>(items: &[T], index: i32) -> Option<&T> {
    items.get(usize::try_from(index).ok()?)
}

/// Whether a format shows a day, so its number counts from the first day of a calendar.
pub(crate) fn is_date(code: &str) -> bool {
    let mut shown = String::new();
    let mut chars = code.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                chars.find(|c| *c == '"');
            }
            '[' => {
                let inside: String = chars.by_ref().take_while(|c| *c != ']').collect();
                // Hours, minutes or seconds in brackets count past a day: a length of time.
                let inside = inside.to_ascii_lowercase();
                let units = ['h', 'm', 's'];
                if units
                    .iter()
                    .any(|unit| !inside.is_empty() && inside.chars().all(|c| c == *unit))
                {
                    return false;
                }
            }
            '\\' | '_' | '*' => {
                chars.next();
            }
            c => shown.push(c.to_ascii_lowercase()),
        }
    }
    // A month and a minute are both `m`; beside hours or seconds it is the minute.
    shown.contains(['y', 'd']) || (shown.contains('m') && !shown.contains(['h', 's']))
}

#[cfg(test)]
mod tests {
    use super::is_date;

    #[test]
    fn formats_that_show_a_day() {
        for code in ["yyyy-mm-dd", "d-mmm", "mmm", "m/d/yy h:mm"] {
            assert!(is_date(code), "{code}");
        }
        for code in [
            "h:mm",
            "[h]:mm",
            "[mm]:ss",
            "[h]",
            "[MM]",
            "[h]:mm:ss",
            "mm:ss",
            "0.00",
            "#,##0 \"days\"",
            "[Red]0",
            "0\\d",
        ] {
            assert!(!is_date(code), "{code}");
        }
    }
}
