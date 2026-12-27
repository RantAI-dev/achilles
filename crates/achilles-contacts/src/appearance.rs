//! The icon and colour an owner or admin picks for a team, a department or a user group.
//!
//! Both are optional: without one the client draws the automatic icon. An icon is a name from the
//! client's icon set (`rocket`) or one emoji. The server checks the form, not the set, so the client
//! can add icons without a server change; a name it does not know draws as the automatic icon.

use achilles_core::error::FieldError;

use crate::error::ContactsError;
use crate::teams::validate::field_error;

/// The colours an icon can have: the shared accent tones of the client.
pub const COLORS: [&str; 9] = [
    "blue", "purple", "teal", "green", "yellow", "orange", "red", "pink", "gray",
];

const MAX_ICON_NAME_LEN: usize = 40;
const MAX_EMOJI_CHARS: usize = 16;

/// A checked icon and colour; `None` leaves that part automatic.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Appearance {
    icon: Option<String>,
    color: Option<String>,
}

/// A change to an [`Appearance`]: an absent field stays, `Some(None)` makes it automatic again.
#[derive(Clone, Debug, Default)]
pub struct AppearancePatch {
    pub icon: Option<Option<String>>,
    pub color: Option<Option<String>>,
}

impl Appearance {
    /// Checks a requested icon and colour, naming `/icon` and `/color` in the refusal.
    pub fn parse(icon: Option<String>, color: Option<String>) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();
        let patch = AppearancePatch::picked(icon, color);
        patch.validate(&mut errors);
        if errors.is_empty() {
            Ok(Self::default().patched(&patch))
        } else {
            Err(ContactsError::Invalid(errors))
        }
    }

    /// An appearance as the database holds it.
    pub(crate) fn stored(icon: Option<String>, color: Option<String>) -> Self {
        Self { icon, color }
    }

    #[must_use]
    pub fn icon(&self) -> Option<&str> {
        self.icon.as_deref()
    }

    #[must_use]
    pub fn color(&self) -> Option<&str> {
        self.color.as_deref()
    }

    /// The icon and colour, for a response that owns them.
    #[must_use]
    pub fn into_parts(self) -> (Option<String>, Option<String>) {
        (self.icon, self.color)
    }

    pub(crate) fn patched(&self, patch: &AppearancePatch) -> Self {
        Self {
            icon: patch.icon.clone().unwrap_or_else(|| self.icon.clone()),
            color: patch.color.clone().unwrap_or_else(|| self.color.clone()),
        }
    }

    /// The API names of the fields that differ, for the audit row.
    pub(crate) fn changed_fields(&self, next: &Self) -> Vec<&'static str> {
        let mut fields = Vec::new();
        if self.icon != next.icon {
            fields.push("icon");
        }
        if self.color != next.color {
            fields.push("color");
        }
        fields
    }
}

impl AppearancePatch {
    /// What a create form picked; `None` leaves that part automatic.
    #[must_use]
    pub fn picked(icon: Option<String>, color: Option<String>) -> Self {
        Self {
            icon: Some(icon),
            color: Some(color),
        }
    }

    pub(crate) fn validate(&self, errors: &mut Vec<FieldError>) {
        if let Some(Some(icon)) = &self.icon
            && !is_icon_name(icon)
            && !is_emoji(icon)
        {
            errors.push(field_error(
                "/icon",
                "invalid",
                "Use an icon name or one emoji.",
            ));
        }
        if let Some(Some(color)) = &self.color
            && !COLORS.contains(&color.as_str())
        {
            errors.push(field_error(
                "/color",
                "invalid",
                "Use one of the listed colors.",
            ));
        }
    }
}

/// `^[a-z][a-z0-9-]{0,39}$`.
fn is_icon_name(value: &str) -> bool {
    value.len() <= MAX_ICON_NAME_LEN
        && value.starts_with(|c: char| c.is_ascii_lowercase())
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Only pictographs and the marks that join them, so no text can stand in for an icon. A family or
/// a flag is several characters, hence a bound instead of a count of one.
fn is_emoji(value: &str) -> bool {
    if is_keycap(value) {
        return true;
    }
    let mut has_pictograph = false;
    let only_emoji = value.chars().all(|c| match u32::from(c) {
        // The joiner, the emoji style mark and the letters of a regional flag.
        0x200D | 0xFE0F | 0xE_0020..=0xE_007F => true,
        0x00A9
        | 0x00AE
        | 0x203C
        | 0x2049
        | 0x2122
        | 0x2139
        | 0x2190..=0x21FF
        | 0x2300..=0x23FF
        | 0x25A0..=0x27BF
        | 0x2900..=0x297F
        | 0x2B00..=0x2BFF
        | 0x3030
        | 0x303D
        | 0x3297
        | 0x3299
        | 0x1_F000..=0x1_FAFF => {
            has_pictograph = true;
            true
        }
        _ => false,
    });
    only_emoji && has_pictograph && value.chars().count() <= MAX_EMOJI_CHARS
}

/// A key such as 1️⃣: a digit, `#` or `*`, then the enclosing mark. The digit alone stays text.
fn is_keycap(value: &str) -> bool {
    value.strip_suffix('\u{20E3}').is_some_and(|key| {
        let key = key.strip_suffix('\u{FE0F}').unwrap_or(key);
        key.len() == 1 && key.starts_with(|c: char| c.is_ascii_digit() || c == '#' || c == '*')
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn refused(icon: Option<&str>, color: Option<&str>) -> Vec<String> {
        match Appearance::parse(icon.map(str::to_owned), color.map(str::to_owned)) {
            Err(ContactsError::Invalid(errors)) => errors.into_iter().map(|e| e.field).collect(),
            _ => Vec::new(),
        }
    }

    #[test]
    fn icon_names_and_emoji_pass() {
        for icon in [
            "rocket",
            "code-xml",
            "layers2",
            "🚀",
            "❤️",
            "👩‍💻",
            "🇮🇩",
            "1️⃣",
            "#️⃣",
        ] {
            assert!(refused(Some(icon), None).is_empty(), "refused {icon}");
        }
        for color in COLORS {
            assert!(refused(None, Some(color)).is_empty(), "refused {color}");
        }
    }

    #[test]
    fn text_markup_and_unknown_colors_are_refused() {
        let long_name = "a".repeat(41);
        let many = "🚀".repeat(17);
        for icon in [
            "",
            " ",
            "Rocket",
            "-rocket",
            "<svg>",
            "hi there",
            "🚀 go",
            "\u{200D}",
            "7",
            "12\u{FE0F}\u{20E3}",
            &long_name,
            &many,
        ] {
            assert_eq!(refused(Some(icon), None), ["/icon"], "accepted {icon:?}");
        }
        assert_eq!(refused(Some("Nope"), Some("#ff0000")), ["/icon", "/color"]);
    }

    #[test]
    fn a_patch_keeps_absent_fields_and_null_goes_back_to_automatic() {
        let blue_rocket =
            Appearance::parse(Some("rocket".to_owned()), Some("blue".to_owned())).unwrap();
        let no_icon = blue_rocket.patched(&AppearancePatch {
            icon: Some(None),
            color: None,
        });
        assert_eq!((no_icon.icon(), no_icon.color()), (None, Some("blue")));
        assert_eq!(blue_rocket.changed_fields(&no_icon), ["icon"]);
    }
}
