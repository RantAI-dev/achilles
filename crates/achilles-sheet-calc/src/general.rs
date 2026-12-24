//! The text of a number without a format of its own. The engine writes every such number from 1e11
//! with five decimals and an exponent, which loses digits, so it is written here.

use achilles_sheet_codec::Workbook;

use crate::read::Formats;
use crate::{SheetValues, Value};

/// The digits a shown number keeps, unless its whole part has more, as the web shows it.
const SHOWN_DIGITS: usize = 11;

/// The most digits a double holds for certain, and the most the CSV import reads.
const FULL_DIGITS: usize = 15;

/// Whether a format code is "general": none, empty, any case.
pub(crate) fn is_general(code: &str) -> bool {
    code.is_empty() || code.eq_ignore_ascii_case("general")
}

/// A number as a cell with the general format shows it: the rule of `generalNumber` in the web's
/// `provisional.ts`, so a cell does not change when the engine's answer arrives.
pub(crate) fn shown_number(number: f64, locale: Option<&str>) -> String {
    let size = number.abs();
    // Below 1e15 no digit of the whole part is lost: a rounded amount would look exact.
    let digits = if size < 1e15 {
        size.trunc().to_string().len().max(SHOWN_DIGITS)
    } else {
        SHOWN_DIGITS
    };
    let rounded = Rounded::new(number, digits);
    let text = if (-6..15).contains(&rounded.exponent) {
        rounded.plain()
    } else {
        rounded.scientific()
    };
    // The one locale the web writes with a decimal comma.
    if locale == Some("id-ID") {
        text.replace('.', ",")
    } else {
        text
    }
}

/// Writes each number of `sheet` that has no format of its own with up to 15 digits and a decimal
/// point, for a file another program reads: the shown text rounds such a number to 11.
pub fn full_numbers(workbook: &Workbook, sheet: &mut SheetValues) {
    let Some(stored) = workbook.sheets.iter().find(|one| one.id == sheet.id) else {
        return;
    };
    let formats = Formats::new(stored);
    for (at, cell) in &mut sheet.cells {
        if let Value::Number(number) = cell.value
            && is_general(formats.of(workbook, *at))
        {
            cell.text = full_number(number);
        }
    }
}

/// Plain as long as that takes at most 15 written digits, the zeros in front included: the CSV
/// import reads no longer number.
fn full_number(number: f64) -> String {
    let rounded = Rounded::new(number, FULL_DIGITS);
    let zeros = usize::try_from(rounded.exponent.unsigned_abs()).unwrap_or(usize::MAX);
    let written = if rounded.exponent < 0 {
        zeros.saturating_add(rounded.digits.len())
    } else {
        zeros.saturating_add(1).max(rounded.digits.len())
    };
    if written > FULL_DIGITS {
        rounded.scientific()
    } else {
        rounded.plain()
    }
}

/// A number rounded as the web rounds it.
struct Rounded {
    sign: &'static str,
    /// The digits without the point and without zeros at the end.
    digits: String,
    /// The power of ten of the first digit.
    exponent: i32,
}

impl Rounded {
    fn new(number: f64, digits: usize) -> Self {
        let size = number.abs();
        // The next double up is past the half, so it rounds up.
        let size = if is_half(size, digits) {
            size.next_up()
        } else {
            size
        };
        let text = format!("{size:.*e}", digits.saturating_sub(1));
        // The web reads the rounded text back and writes the shortest form of that double, which
        // differs for the smallest numbers. It reads the largest as infinity; this does not.
        let text = match text.parse::<f64>() {
            Ok(back) if back.is_finite() => format!("{back:e}"),
            _ => text,
        };
        let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
        let kept: String = mantissa.chars().filter(char::is_ascii_digit).collect();
        let kept = match kept.trim_end_matches('0') {
            "" => "0",
            kept => kept,
        };
        Self {
            sign: if number < 0.0 { "-" } else { "" },
            digits: kept.to_owned(),
            exponent: exponent.parse().unwrap_or(0),
        }
    }

    fn plain(&self) -> String {
        let (sign, digits) = (self.sign, self.digits.as_str());
        let places = usize::try_from(self.exponent.unsigned_abs()).unwrap_or(0);
        if self.exponent < 0 {
            let zeros = "0".repeat(places.saturating_sub(1));
            return format!("{sign}0.{zeros}{digits}");
        }
        let whole_digits = places.saturating_add(1);
        match digits.split_at_checked(whole_digits) {
            Some((whole, rest)) if !rest.is_empty() => format!("{sign}{whole}.{rest}"),
            _ => {
                let zeros = "0".repeat(whole_digits.saturating_sub(digits.len()));
                format!("{sign}{digits}{zeros}")
            }
        }
    }

    fn scientific(&self) -> String {
        let Self {
            sign,
            digits,
            exponent,
        } = self;
        match digits.split_at_checked(1) {
            Some((first, rest)) if !rest.is_empty() => {
                format!("{sign}{first}.{rest}E{exponent:+}")
            }
            _ => format!("{sign}{digits}E{exponent:+}"),
        }
    }
}

/// Whether `size` is exactly half way between two numbers of `digits` digits. Rust rounds such a
/// half to even, the web away from zero.
fn is_half(size: f64, digits: usize) -> bool {
    // 40 places pick the candidates. No double has more than 767 digits, so 766 places are exact.
    [40, 766].into_iter().all(|places| {
        let long = format!("{size:.places$e}");
        let mut rest = long
            .chars()
            .take_while(|found| *found != 'e')
            .filter(char::is_ascii_digit)
            .skip(digits);
        rest.next() == Some('5') && rest.all(|digit| digit == '0')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No document stores an empty format, so no shared case can hold one.
    #[test]
    fn general_is_no_format_an_empty_one_and_the_word_in_any_case() {
        for code in ["", "general", "General", "GENERAL"] {
            assert!(is_general(code), "{code}");
        }
        for code in ["0", "General ", "0;General"] {
            assert!(!is_general(code), "{code}");
        }
    }
}
