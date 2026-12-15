//! The kind of a workspace asset, shared across crates.

/// The kind of a workspace asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "lowercase")]
pub enum AssetKind {
    File,
    Doc,
    Sheet,
    Slide,
    Form,
    Base,
}

impl AssetKind {
    /// Every kind, in declaration order.
    pub const ALL: [AssetKind; 6] = [
        AssetKind::File,
        AssetKind::Doc,
        AssetKind::Sheet,
        AssetKind::Slide,
        AssetKind::Form,
        AssetKind::Base,
    ];

    /// The wire and storage string for this kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            AssetKind::File => "file",
            AssetKind::Doc => "doc",
            AssetKind::Sheet => "sheet",
            AssetKind::Slide => "slide",
            AssetKind::Form => "form",
            AssetKind::Base => "base",
        }
    }

    /// The exact inverse of [`AssetKind::as_str`]; any other string is `None`.
    #[must_use]
    pub fn parse(s: &str) -> Option<AssetKind> {
        match s {
            "file" => Some(AssetKind::File),
            "doc" => Some(AssetKind::Doc),
            "sheet" => Some(AssetKind::Sheet),
            "slide" => Some(AssetKind::Slide),
            "form" => Some(AssetKind::Form),
            "base" => Some(AssetKind::Base),
            _ => None,
        }
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn all_kinds_round_trip_through_as_str_and_parse() {
        assert_eq!(
            AssetKind::ALL,
            [
                AssetKind::File,
                AssetKind::Doc,
                AssetKind::Sheet,
                AssetKind::Slide,
                AssetKind::Form,
                AssetKind::Base,
            ]
        );
        for kind in AssetKind::ALL {
            assert_eq!(AssetKind::parse(kind.as_str()), Some(kind));
        }
        assert_eq!(AssetKind::File.as_str(), "file");
        assert_eq!(AssetKind::Doc.as_str(), "doc");
        assert_eq!(AssetKind::Sheet.as_str(), "sheet");
        assert_eq!(AssetKind::Slide.as_str(), "slide");
        assert_eq!(AssetKind::Form.as_str(), "form");
        assert_eq!(AssetKind::Base.as_str(), "base");
    }

    #[test]
    fn parse_rejects_non_exact_spellings() {
        for s in ["Doc", "", " doc", "folder"] {
            assert_eq!(AssetKind::parse(s), None, "{s:?}");
        }
    }

    #[test]
    fn serde_json_uses_the_lowercase_name() {
        assert_eq!(
            serde_json::to_string(&AssetKind::Slide).unwrap(),
            "\"slide\""
        );
        assert_eq!(
            serde_json::from_str::<AssetKind>("\"sheet\"").unwrap(),
            AssetKind::Sheet
        );
        assert!(serde_json::from_str::<AssetKind>("\"Sheet\"").is_err());
    }
}
