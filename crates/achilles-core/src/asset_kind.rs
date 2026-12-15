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
    use std::fmt;

    use serde::ser::{
        self, Serialize, SerializeMap, SerializeSeq, SerializeStruct, SerializeStructVariant,
        SerializeTuple, SerializeTupleStruct, SerializeTupleVariant, Serializer,
    };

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

    /// Captures the variant name serde passes for a unit variant. `achilles-core` has no
    /// `serde_json` dependency, so this stands in for JSON for the enum case.
    struct Capture(String);

    #[derive(Debug)]
    struct Bad;

    impl fmt::Display for Bad {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("unsupported in the test serializer")
        }
    }

    impl ser::Error for Bad {
        fn custom<T: fmt::Display>(_: T) -> Self {
            Bad
        }
    }

    impl Serializer for Capture {
        type Ok = Capture;
        type Error = Bad;
        type SerializeSeq = Capture;
        type SerializeTuple = Capture;
        type SerializeTupleStruct = Capture;
        type SerializeTupleVariant = Capture;
        type SerializeMap = Capture;
        type SerializeStruct = Capture;
        type SerializeStructVariant = Capture;

        fn serialize_bool(self, _: bool) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_i8(self, _: i8) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_i16(self, _: i16) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_i32(self, _: i32) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_i64(self, _: i64) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_i128(self, _: i128) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_u8(self, _: u8) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_u16(self, _: u16) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_u32(self, _: u32) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_u64(self, _: u64) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_u128(self, _: u128) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_f32(self, _: f32) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_f64(self, _: f64) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_char(self, _: char) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_str(self, v: &str) -> Result<Capture, Bad> {
            Ok(Capture(v.to_owned()))
        }
        fn serialize_bytes(self, _: &[u8]) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_none(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_some<T: ?Sized + Serialize>(self, _: &T) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_unit(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_unit_struct(self, _: &'static str) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_unit_variant(
            self,
            _: &'static str,
            _: u32,
            variant: &'static str,
        ) -> Result<Capture, Bad> {
            Ok(Capture(variant.to_owned()))
        }
        fn serialize_newtype_struct<T: ?Sized + Serialize>(
            self,
            _: &'static str,
            _: &T,
        ) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_newtype_variant<T: ?Sized + Serialize>(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: &T,
        ) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_seq(self, _: Option<usize>) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_tuple(self, _: usize) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_tuple_struct(self, _: &'static str, _: usize) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_tuple_variant(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: usize,
        ) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_map(self, _: Option<usize>) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_struct(self, _: &'static str, _: usize) -> Result<Capture, Bad> {
            Err(Bad)
        }
        fn serialize_struct_variant(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: usize,
        ) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeSeq for Capture {
        fn serialize_element<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeTuple for Capture {
        fn serialize_element<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeTupleStruct for Capture {
        fn serialize_field<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeTupleVariant for Capture {
        fn serialize_field<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeMap for Capture {
        fn serialize_key<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn serialize_value<T: ?Sized + Serialize>(&mut self, _: &T) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeStruct for Capture {
        fn serialize_field<T: ?Sized + Serialize>(
            &mut self,
            _: &'static str,
            _: &T,
        ) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    impl SerializeStructVariant for Capture {
        fn serialize_field<T: ?Sized + Serialize>(
            &mut self,
            _: &'static str,
            _: &T,
        ) -> Result<(), Bad> {
            Err(Bad)
        }
        fn end(self) -> Result<Capture, Bad> {
            Err(Bad)
        }
    }

    #[test]
    fn serde_json_of_slide_is_the_quoted_lowercase_name() {
        let captured = AssetKind::Slide.serialize(Capture(String::new())).unwrap();
        assert_eq!(format!("\"{}\"", captured.0), "\"slide\"");
    }
}
