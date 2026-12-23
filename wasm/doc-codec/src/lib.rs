//! WebAssembly bindings for `achilles-doc-codec`: JSON text in, JSON text out.
//!
//! Errors cross the boundary as the codec's API error code and nothing else, so no
//! document text, parser detail, or limit number reaches JavaScript.

use achilles_doc_codec::{CodecError, Violation, YNode};
use wasm_bindgen::prelude::*;

fn markdown_to_pm_json(md: &str) -> Result<String, &'static str> {
    let doc = achilles_doc_codec::markdown_to_pm(md).map_err(|err| err.api_error_code())?;
    serde_json::to_string(&doc).map_err(|_| "internal")
}

fn pm_to_markdown_text(json: &str) -> Result<String, &'static str> {
    let doc =
        achilles_doc_codec::parse_pm_json(json.as_bytes()).map_err(|err| err.api_error_code())?;
    achilles_doc_codec::validate_doc(&doc)
        .map_err(|violations| CodecError::Schema(violations).api_error_code())?;
    achilles_doc_codec::pm_to_markdown(&doc).map_err(|err| err.api_error_code())
}

fn validate_doc_json(json: &str) -> Result<String, &'static str> {
    let doc =
        achilles_doc_codec::parse_pm_json(json.as_bytes()).map_err(|err| err.api_error_code())?;
    let violations: Vec<Violation> = match achilles_doc_codec::validate_doc(&doc) {
        Ok(()) => Vec::new(),
        Err(violations) => violations.0,
    };
    serde_json::to_string(&violations).map_err(|_| "internal")
}

/// Deepest bracket nesting `yToPm` reads. A document 64 levels deep, the limit of the web caller,
/// stays under it with its text runs and mark attributes.
const MAX_JSON_DEPTH: usize = 256;

/// Whether `json` nests `[` and `{` at most `max` deep, so parsing it cannot exhaust the stack.
fn nesting_within(json: &str, max: usize) -> bool {
    let (mut depth, mut in_string, mut escaped) = (0_usize, false, false);
    for byte in json.bytes() {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > max {
                    return false;
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    true
}

fn y_to_pm_json(json: &str) -> Result<String, &'static str> {
    if !nesting_within(json, MAX_JSON_DEPTH) {
        return Err("invalid_request");
    }
    let mut reader = serde_json::Deserializer::from_str(json);
    // serde_json stops at 128 brackets, which is under 64 levels of elements.
    reader.disable_recursion_limit();
    let mut values = reader.into_iter::<Vec<YNode>>();
    let (Some(Ok(nodes)), None) = (values.next(), values.next()) else {
        return Err("invalid_request");
    };
    let (doc, _repairs) =
        achilles_doc_codec::y_to_pm(&nodes).map_err(|err| err.api_error_code())?;
    serde_json::to_string(&doc).map_err(|_| "internal")
}

#[wasm_bindgen(js_name = "markdownToPm")]
pub fn markdown_to_pm_wasm(md: &str) -> Result<String, JsError> {
    markdown_to_pm_json(md).map_err(JsError::new)
}

#[wasm_bindgen(js_name = "pmToMarkdown")]
pub fn pm_to_markdown_wasm(json: &str) -> Result<String, JsError> {
    pm_to_markdown_text(json).map_err(JsError::new)
}

#[wasm_bindgen(js_name = "validateDoc")]
pub fn validate_doc_wasm(json: &str) -> Result<String, JsError> {
    validate_doc_json(json).map_err(JsError::new)
}

/// The root fragment's children as `YNode` JSON, returned as checked and repaired ProseMirror JSON.
#[wasm_bindgen(js_name = "yToPm")]
pub fn y_to_pm_wasm(json: &str) -> Result<String, JsError> {
    y_to_pm_json(json).map_err(JsError::new)
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{markdown_to_pm_json, pm_to_markdown_text, validate_doc_json, y_to_pm_json};

    #[test]
    fn markdown_round_trips() {
        let json = markdown_to_pm_json("# Quarterly plan\n").expect("markdown converts");
        let md = pm_to_markdown_text(&json).expect("document converts back");
        assert!(md.contains("# Quarterly plan"), "got: {md}");
    }

    #[test]
    fn oversized_markdown_is_payload_too_large() {
        let big = "a".repeat(achilles_doc_codec::MAX_IMPORT_BYTES + 1);
        assert_eq!(markdown_to_pm_json(&big), Err("payload_too_large"));
    }

    #[test]
    fn oversized_json_is_payload_too_large() {
        let text = "b".repeat(achilles_doc_codec::MAX_IMPORT_BYTES);
        let json = format!(
            "{{\"type\":\"doc\",\"content\":[{{\"type\":\"paragraph\",\"content\":[{{\"type\":\"text\",\"text\":\"{text}\"}}]}}]}}"
        );
        assert_eq!(pm_to_markdown_text(&json), Err("payload_too_large"));
        assert_eq!(validate_doc_json(&json), Err("payload_too_large"));
    }

    #[test]
    fn schema_violation_is_invalid_request_for_markdown_but_listed_for_validate() {
        let json = "{\"type\":\"doc\",\"content\":[{\"type\":\"notANode\"}]}";
        assert_eq!(pm_to_markdown_text(json), Err("invalid_request"));
        let violations = validate_doc_json(json).expect("violations are returned, not thrown");
        assert!(violations.contains("unknown_node"), "got: {violations}");
    }

    #[test]
    fn malformed_json_is_invalid_request() {
        assert_eq!(pm_to_markdown_text("not json"), Err("invalid_request"));
        assert_eq!(validate_doc_json("not json"), Err("invalid_request"));
    }

    #[test]
    fn valid_document_has_no_violations() {
        let json = markdown_to_pm_json("Hello").expect("markdown converts");
        assert_eq!(validate_doc_json(&json).expect("validates"), "[]");
    }

    /// `levels` block quotes around one paragraph, as `YNode` JSON.
    fn quoted(levels: usize) -> String {
        let open = "{\"kind\":\"element\",\"name\":\"blockquote\",\"children\":[".repeat(levels);
        let paragraph = "{\"kind\":\"element\",\"name\":\"paragraph\",\"children\":[{\"kind\":\"text\",\"runs\":[{\"text\":\"[{\\\"\",\"format\":{\"link\":{\"href\":\"https://example.com\"}}}]}]}";
        format!("[{open}{paragraph}{}]", "]}".repeat(levels))
    }

    #[test]
    fn a_tree_of_64_levels_is_read_and_a_far_deeper_one_is_invalid_request() {
        let doc = y_to_pm_json(&quoted(63)).expect("64 levels are read");
        assert!(doc.starts_with("{\"type\":\"doc\""), "got: {doc}");
        assert_eq!(y_to_pm_json(&quoted(200)), Err("invalid_request"));
        assert_eq!(y_to_pm_json(&"[".repeat(1_000_000)), Err("invalid_request"));
    }

    #[test]
    fn malformed_y_nodes_are_invalid_request() {
        for bad in ["not json", "{}", "[{\"kind\":\"nope\"}]", "[] []", ""] {
            assert_eq!(y_to_pm_json(bad), Err("invalid_request"), "{bad:?}");
        }
    }
}
