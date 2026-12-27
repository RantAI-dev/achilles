//! Where a thread is anchored: a range of a Doc's text, or a slide of a deck or one object of it.

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::FieldError;
use achilles_slide_codec::ids::is_id;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Anchor;
use super::anchor::{decode_anchor_end, encode_anchor_bytes};
use super::rules::{
    slide_thread_create_request_hash, thread_create_request_hash, validate_generation,
    validate_quoted_text,
};

/// A slide, or one object on it, by the ids the deck gives them. The server opens no deck, so it
/// checks their form only, and a thread keeps its anchor when the slide or object is deleted.
// The database allows 512 bytes of PostgreSQL's `jsonb::text`, the spaces it writes included. Two
// deck ids stay far below; count them for a cell anchor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlideAnchor {
    pub page_id: String,
    pub element_id: Option<String>,
}

/// The anchor of a thread and what goes with each form.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ThreadAnchor {
    Text {
        range: Anchor,
        generation: i64,
        quoted_text: String,
    },
    Slide {
        object: SlideAnchor,
        quoted_text: Option<String>,
    },
}

impl ThreadAnchor {
    /// The one kind of asset this form is for. A text row has no `anchor_object` and an object row
    /// no text columns; the server of the release before fails to read a Doc with an object row.
    #[must_use]
    pub const fn asset_kind(&self) -> AssetKind {
        match self {
            Self::Text { .. } => AssetKind::Doc,
            Self::Slide { .. } => AssetKind::Slide,
        }
    }
}

/// `anchor_object` as stored. Sheets add their own `kind`; nothing writes one yet.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum StoredObject {
    #[serde(rename_all = "camelCase")]
    Slide {
        page_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        element_id: Option<String>,
    },
}

/// The anchor columns of one thread row.
#[derive(Debug, Default)]
pub(crate) struct AnchorColumns {
    pub start: Option<Vec<u8>>,
    pub end: Option<Vec<u8>>,
    pub generation: Option<i64>,
    pub quoted_text: Option<String>,
    pub object: Option<String>,
}

impl AnchorColumns {
    /// The anchor a row holds; `None` when it holds neither form whole.
    pub(crate) fn read(self) -> Option<ThreadAnchor> {
        let Self {
            start,
            end,
            generation,
            quoted_text,
            object,
        } = self;
        match (object, start, end, generation) {
            (None, Some(start), Some(end), Some(generation)) => Some(ThreadAnchor::Text {
                range: Anchor {
                    start: encode_anchor_bytes(&start),
                    end: encode_anchor_bytes(&end),
                },
                generation,
                quoted_text: quoted_text?,
            }),
            (Some(object), None, None, None) => {
                let StoredObject::Slide {
                    page_id,
                    element_id,
                } = serde_json::from_str(&object).ok()?;
                Some(ThreadAnchor::Slide {
                    object: SlideAnchor {
                        page_id,
                        element_id,
                    },
                    quoted_text,
                })
            }
            _ => None,
        }
    }
}

fn validate_id(field: &str, id: &str, errors: &mut Vec<FieldError>) {
    if !is_id(id) {
        errors.push(FieldError {
            field: field.to_owned(),
            code: "invalid".to_owned(),
            message: "An id is 1 to 16 letters, digits, underscores or hyphens.".to_owned(),
        });
    }
}

/// An anchor whose values passed their checks, in the bytes the row and the request hash take.
#[derive(Debug)]
pub(crate) enum CheckedAnchor {
    Text {
        start: Vec<u8>,
        end: Vec<u8>,
        generation: i64,
        quoted_text: String,
    },
    Slide {
        object: SlideAnchor,
        quoted_text: Option<String>,
    },
}

impl CheckedAnchor {
    /// Checks every value of `anchor`, adding one error per bad field in the order of the body.
    pub(crate) fn check(anchor: ThreadAnchor, errors: &mut Vec<FieldError>) -> Self {
        match anchor {
            ThreadAnchor::Text {
                range,
                generation,
                quoted_text,
            } => {
                let mut bytes = |raw: &str, field: &str| {
                    decode_anchor_end(raw, field).unwrap_or_else(|err| {
                        errors.push(err);
                        Vec::new()
                    })
                };
                Self::Text {
                    start: bytes(&range.start, "/anchor/start"),
                    end: bytes(&range.end, "/anchor/end"),
                    generation: validate_generation(generation, errors),
                    quoted_text: validate_quoted_text(&quoted_text, errors),
                }
            }
            ThreadAnchor::Slide {
                object,
                quoted_text,
            } => {
                validate_id("/anchor/pageId", &object.page_id, errors);
                if let Some(element_id) = &object.element_id {
                    validate_id("/anchor/elementId", element_id, errors);
                }
                Self::Slide {
                    object,
                    quoted_text: quoted_text.map(|text| validate_quoted_text(&text, errors)),
                }
            }
        }
    }

    /// The hash an `Idempotency-Key` of this thread's creation is held to.
    pub(crate) fn request_hash(
        &self,
        asset_id: Uuid,
        trimmed_body: &str,
        mention_user_ids: &[Uuid],
    ) -> [u8; 32] {
        match self {
            Self::Text {
                start,
                end,
                generation,
                quoted_text,
            } => thread_create_request_hash(
                asset_id,
                start,
                end,
                *generation,
                quoted_text,
                trimmed_body,
                mention_user_ids,
            ),
            Self::Slide {
                object,
                quoted_text,
            } => slide_thread_create_request_hash(
                asset_id,
                object,
                quoted_text.as_deref(),
                trimmed_body,
                mention_user_ids,
            ),
        }
    }

    pub(crate) fn columns(&self) -> Result<AnchorColumns, serde_json::Error> {
        Ok(match self {
            Self::Text {
                start,
                end,
                generation,
                quoted_text,
            } => AnchorColumns {
                start: Some(start.clone()),
                end: Some(end.clone()),
                generation: Some(*generation),
                quoted_text: Some(quoted_text.clone()),
                object: None,
            },
            Self::Slide {
                object,
                quoted_text,
            } => AnchorColumns {
                quoted_text: quoted_text.clone(),
                object: Some(serde_json::to_string(&StoredObject::Slide {
                    page_id: object.page_id.clone(),
                    element_id: object.element_id.clone(),
                })?),
                ..AnchorColumns::default()
            },
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    fn refused_fields(page_id: &str, element_id: Option<&str>, quote: Option<&str>) -> Vec<String> {
        let mut errors = Vec::new();
        CheckedAnchor::check(
            ThreadAnchor::Slide {
                object: SlideAnchor {
                    page_id: page_id.to_owned(),
                    element_id: element_id.map(str::to_owned),
                },
                quoted_text: quote.map(str::to_owned),
            },
            &mut errors,
        );
        errors.into_iter().map(|error| error.field).collect()
    }

    #[test]
    fn an_id_of_another_form_is_refused_on_its_field() {
        let long = "a".repeat(17);
        let huge = "a".repeat(100_000);
        for bad in [
            "",
            " ",
            "a b",
            "s1 ",
            "s1\n",
            "s1\0",
            "r1:c1",
            "../s1",
            "s/1",
            "é",
            "ｓ１",
            "s1'; DROP TABLE doc_comments;--",
            r#"s1","kind":"cell"#,
            &long,
            &huge,
        ] {
            assert_eq!(
                refused_fields(bad, None, None),
                ["/anchor/pageId"],
                "{bad:?}"
            );
            assert_eq!(
                refused_fields("s1", Some(bad), None),
                ["/anchor/elementId"],
                "{bad:?}"
            );
        }
        let both = refused_fields("", Some(""), Some(""));
        assert_eq!(both, ["/anchor/pageId", "/anchor/elementId", "/quotedText"]);
    }

    #[test]
    fn a_slide_anchor_takes_the_ids_of_a_deck_and_an_optional_quote() {
        let widest = "Az09_-Az09_-Az09";
        for (page, element, quote) in [
            ("a", None, None),
            (widest, Some(widest), Some("what it said")),
        ] {
            assert_eq!(refused_fields(page, element, quote), Vec::<String>::new());
        }
        let long_quote = "q".repeat(501);
        for bad in ["", "a\u{7}", &long_quote] {
            assert_eq!(refused_fields("s1", None, Some(bad)), ["/quotedText"]);
        }
    }

    #[test]
    fn the_largest_slide_anchor_fits_the_database_check() {
        let id = "a".repeat(16);
        let stored = serde_json::to_string(&StoredObject::Slide {
            page_id: id.clone(),
            element_id: Some(id),
        })
        .unwrap();
        // PostgreSQL writes a space after each ':' and ','; no id holds either.
        let spaces = stored.matches([':', ',']).count();
        assert_eq!(stored.len() + spaces, 80);
        assert!(stored.len() + spaces <= 512);
    }

    /// A retry that spans the deploy must still find its key.
    #[test]
    fn the_request_hash_of_a_doc_thread_is_the_one_it_was() {
        let anchor = CheckedAnchor::Text {
            start: vec![1, 2, 3],
            end: vec![4, 5],
            generation: 7,
            quoted_text: "launch".to_owned(),
        };
        let hash = anchor.request_hash(
            Uuid::from_u128(1),
            "Check this",
            &[Uuid::from_u128(3), Uuid::from_u128(2)],
        );
        let hex: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            hex,
            "de30b08d6dfda376467beba8e0048758f6edd20afb5e20ea7721dbb5fc0acd76"
        );
    }

    #[test]
    fn every_part_of_a_slide_thread_changes_its_hash() {
        let hash = |page: &str, element: Option<&str>, quote: Option<&str>| {
            CheckedAnchor::Slide {
                object: SlideAnchor {
                    page_id: page.to_owned(),
                    element_id: element.map(str::to_owned),
                },
                quoted_text: quote.map(str::to_owned),
            }
            .request_hash(Uuid::from_u128(1), "Check this", &[])
        };
        let all = [
            hash("s1", None, None),
            hash("s2", None, None),
            hash("s1", Some("title"), None),
            hash("s1", None, Some("title")),
            hash("s1", Some("title"), Some("title")),
        ];
        let distinct: std::collections::BTreeSet<[u8; 32]> = all.iter().copied().collect();
        assert_eq!(distinct.len(), all.len());
    }
}
