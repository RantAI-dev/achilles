//! WebAssembly bindings for `achilles-doc-codec`: JSON text in, JSON text out.
//!
//! Errors cross the boundary as the codec's API error code and nothing else, so no
//! document text, parser detail, or limit number reaches JavaScript.

use achilles_doc_codec::{CodecError, Violation};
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

#[wasm_bindgen(js_name = "markdownToPm")]
#[allow(
    unsafe_code,
    reason = "wasm-bindgen's generated glue for this export is unsafe"
)]
pub fn markdown_to_pm_wasm(md: &str) -> Result<String, JsError> {
    markdown_to_pm_json(md).map_err(JsError::new)
}

#[wasm_bindgen(js_name = "pmToMarkdown")]
#[allow(
    unsafe_code,
    reason = "wasm-bindgen's generated glue for this export is unsafe"
)]
pub fn pm_to_markdown_wasm(json: &str) -> Result<String, JsError> {
    pm_to_markdown_text(json).map_err(JsError::new)
}

#[wasm_bindgen(js_name = "validateDoc")]
#[allow(
    unsafe_code,
    reason = "wasm-bindgen's generated glue for this export is unsafe"
)]
pub fn validate_doc_wasm(json: &str) -> Result<String, JsError> {
    validate_doc_json(json).map_err(JsError::new)
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{markdown_to_pm_json, pm_to_markdown_text, validate_doc_json};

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
}
