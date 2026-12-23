//! The numbers of OOXML attributes, each held inside the range its schema type allows, so that
//! arithmetic on them cannot overflow.

use crate::error::OfficeError;

/// English Metric Units in one point.
pub const EMU_PER_POINT: i64 = 12_700;
/// The `ST_TextPoint` bound, in 1/100 point either way.
const MAX_CENTIPOINTS: i32 = 400_000;
/// Units of [`Angle`] in one degree.
const ANGLE_PER_DEGREE: i32 = 60_000;
const FULL_TURN: i32 = 360 * ANGLE_PER_DEGREE;
/// Units of [`Percent`] that make 100%.
const PERCENT_WHOLE: i32 = 100_000;

/// A length in English Metric Units (`ST_Coordinate`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Emu(i64);

impl Emu {
    pub const MIN: i64 = -27_273_042_329_600;
    pub const MAX: i64 = 27_273_042_316_900;

    pub fn new(value: i64) -> Result<Self, OfficeError> {
        if (Self::MIN..=Self::MAX).contains(&value) {
            Ok(Self(value))
        } else {
            Err(OfficeError::Invalid)
        }
    }

    pub fn parse(text: &str) -> Result<Self, OfficeError> {
        Self::new(integer(text)?)
    }

    #[must_use]
    pub const fn get(self) -> i64 {
        self.0
    }

    #[must_use]
    pub fn to_points(self) -> f64 {
        self.0 as f64 / EMU_PER_POINT as f64
    }
}

/// A length in points that is known to fit [`Emu`].
#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd)]
pub struct Points(f64);

impl Points {
    pub fn new(value: f64) -> Result<Self, OfficeError> {
        let emu = value * EMU_PER_POINT as f64;
        // NaN is in no range, so this refuses it too.
        if (Emu::MIN as f64..=Emu::MAX as f64).contains(&emu) {
            Ok(Self(value))
        } else {
            Err(OfficeError::Invalid)
        }
    }

    pub fn parse(text: &str) -> Result<Self, OfficeError> {
        Self::new(trim(text).parse().map_err(|_| OfficeError::Invalid)?)
    }

    #[must_use]
    pub const fn get(self) -> f64 {
        self.0
    }

    /// The nearest whole EMU.
    #[must_use]
    pub fn to_emu(self) -> Emu {
        Emu((self.0 * EMU_PER_POINT as f64).round() as i64)
    }

    /// The nearest 1/100 point, refused outside the text size range.
    pub fn to_centipoints(self) -> Result<CentiPoints, OfficeError> {
        // The cast saturates, and a saturated value is outside the range.
        CentiPoints::new((self.0 * 100.0).round() as i32)
    }
}

/// A text size or spacing in 1/100 point (`ST_TextPoint`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct CentiPoints(i32);

impl CentiPoints {
    pub fn new(value: i32) -> Result<Self, OfficeError> {
        if (-MAX_CENTIPOINTS..=MAX_CENTIPOINTS).contains(&value) {
            Ok(Self(value))
        } else {
            Err(OfficeError::Invalid)
        }
    }

    pub fn parse(text: &str) -> Result<Self, OfficeError> {
        Self::new(narrow(integer(text)?)?)
    }

    #[must_use]
    pub const fn get(self) -> i32 {
        self.0
    }

    #[must_use]
    pub fn to_points(self) -> f64 {
        f64::from(self.0) / 100.0
    }
}

/// An angle in 1/60000 degree, clockwise (`ST_Angle`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Angle(i32);

impl Angle {
    #[must_use]
    pub const fn new(value: i32) -> Self {
        Self(value)
    }

    pub fn parse(text: &str) -> Result<Self, OfficeError> {
        Ok(Self(narrow(integer(text)?)?))
    }

    #[must_use]
    pub const fn get(self) -> i32 {
        self.0
    }

    /// The same direction within one turn, `0..360` degrees.
    #[must_use]
    pub const fn normalized(self) -> Self {
        Self(self.0.rem_euclid(FULL_TURN))
    }

    #[must_use]
    pub fn to_degrees(self) -> f64 {
        f64::from(self.0) / f64::from(ANGLE_PER_DEGREE)
    }
}

/// A percentage in 1/1000 percent: `50000` and `50%` are both a half (`ST_Percentage`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Percent(i32);

impl Percent {
    #[must_use]
    pub const fn new(thousandths: i32) -> Self {
        Self(thousandths)
    }

    /// Reads the transitional integer spelling and the strict `%` spelling. Digits past the
    /// third decimal of the strict one are dropped.
    pub fn parse(text: &str) -> Result<Self, OfficeError> {
        let text = trim(text);
        let thousandths = match text.strip_suffix('%') {
            None => integer(text)?,
            Some(number) => decimal_thousandths(number)?,
        };
        Ok(Self(narrow(thousandths)?))
    }

    #[must_use]
    pub const fn get(self) -> i32 {
        self.0
    }

    /// `1.0` for 100%.
    #[must_use]
    pub fn to_fraction(self) -> f64 {
        f64::from(self.0) / f64::from(PERCENT_WHOLE)
    }
}

/// An angle within one turn (`ST_PositiveFixedAngle`), what a hue takes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct FixedAngle(Angle);

impl FixedAngle {
    /// An angle outside the turn becomes the same direction inside it.
    #[must_use]
    pub const fn new(angle: Angle) -> Self {
        Self(angle.normalized())
    }

    #[must_use]
    pub const fn get(self) -> Angle {
        self.0
    }
}

/// From 0% to 100% (`ST_PositiveFixedPercentage`), what `tint`, `shade` and `alpha` take.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct FixedPercent(Percent);

impl FixedPercent {
    /// A value outside the range is brought to the nearer end.
    #[must_use]
    pub fn new(percent: Percent) -> Self {
        Self(Percent(percent.0.clamp(0, PERCENT_WHOLE)))
    }

    #[must_use]
    pub const fn get(self) -> Percent {
        self.0
    }
}

/// XML Schema collapses the blanks around a number.
fn trim(text: &str) -> &str {
    text.trim_matches([' ', '\t', '\r', '\n'])
}

fn integer(text: &str) -> Result<i64, OfficeError> {
    trim(text).parse().map_err(|_| OfficeError::Invalid)
}

fn narrow(value: i64) -> Result<i32, OfficeError> {
    i32::try_from(value).map_err(|_| OfficeError::Invalid)
}

/// `-?digits(.digits)?` as thousandths.
fn decimal_thousandths(number: &str) -> Result<i64, OfficeError> {
    let (sign, unsigned) = match number.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, number),
    };
    let (whole, fraction) = match unsigned.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (unsigned, None),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|fraction| !digits(fraction)) {
        return Err(OfficeError::Invalid);
    }
    let mut thousandths: i64 = 0;
    for (byte, scale) in fraction.unwrap_or_default().bytes().zip([100, 10, 1]) {
        thousandths += i64::from(byte - b'0') * scale;
    }
    whole
        .parse::<i64>()
        .ok()
        .and_then(|whole| whole.checked_mul(1_000))
        .and_then(|whole| whole.checked_add(thousandths))
        .map(|value| value * sign)
        .ok_or(OfficeError::Invalid)
}
