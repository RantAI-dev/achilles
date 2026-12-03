#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! SigV4 vectors. The first is AWS's documented presigned-URL example; the others were produced by
//! botocore 1.34 (which reproduces the AWS example) with the clock fixed at 2026-12-03T10:00:00Z.
//! Written by the lead before the build; do not edit to make a test pass.

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_blobs::sigv4::{Credentials, Request, presign_url, sign_headers};

/// 2013-05-24T00:00:00Z
const AWS_EXAMPLE_TIME: u64 = 1_369_353_600;
/// 2026-12-03T10:00:00Z
const NOW: u64 = 1_796_292_000;

fn at(secs: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(secs)
}

fn creds(access: &str, secret: &str, region: &str) -> Credentials {
    Credentials {
        access_key_id: access.to_owned(),
        secret_access_key: secret.to_owned(),
        region: region.to_owned(),
    }
}

fn contract_creds(region: &str) -> Credentials {
    creds("contract-test", "contract-test-secret", region)
}

fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap();
            out.push(u8::from_str_radix(hex, 16).unwrap());
            i += 3;
        } else {
            // A literal '+' in a query value would be ambiguous; SigV4 encodes it as %2B.
            assert_ne!(bytes[i], b'+', "unencoded '+' in {raw}");
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap()
}

/// Splits a URL into the part before `?` and its decoded query parameters.
fn split(url: &str) -> (String, BTreeMap<String, String>) {
    let (base, query) = url.split_once('?').expect("a presigned URL has a query");
    let mut params = BTreeMap::new();
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').expect("key=value");
        let previous = params.insert(decode(key), decode(value));
        assert!(previous.is_none(), "duplicate query parameter {key}");
    }
    (base.to_owned(), params)
}

fn expect_url(actual: &str, expected: &str) {
    let (actual_base, actual_query) = split(actual);
    let (expected_base, expected_query) = split(expected);
    assert_eq!(actual_base, expected_base, "{actual}");
    assert_eq!(actual_query, expected_query, "{actual}");
}

#[test]
fn reproduces_the_aws_documented_presigned_url() {
    let url = presign_url(
        &creds(
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "us-east-1",
        ),
        &Request {
            method: "GET",
            endpoint: "https://examplebucket.s3.amazonaws.com",
            path: "/test.txt",
            query: &[],
            headers: &[],
        },
        Duration::from_secs(86_400),
        at(AWS_EXAMPLE_TIME),
    );
    expect_url(
        &url,
        "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
}

#[test]
fn an_upload_url_signs_the_public_host_and_every_upload_header() {
    let url = presign_url(
        &contract_creds("us-east-1"),
        &Request {
            method: "PUT",
            endpoint: "http://localhost:8333",
            path: "/achilles-test/uploads/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91",
            query: &[],
            // Mixed case on purpose: header names are case-insensitive and signed lowercase.
            headers: &[
                ("Content-Type", "text/plain"),
                (
                    "Content-Disposition",
                    "attachment; filename=\"r_sum_ (1).txt\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20(1).txt",
                ),
                ("content-length", "11"),
                (
                    "x-amz-checksum-sha256",
                    "uU0nuZNNPgilLlLX2n2r+sSE7+N6U4DukIj3rOLvzek=",
                ),
            ],
        },
        Duration::from_secs(900),
        at(NOW),
    );
    expect_url(
        &url,
        "http://localhost:8333/achilles-test/uploads/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=contract-test%2F20261203%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261203T100000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=content-disposition%3Bcontent-length%3Bcontent-type%3Bhost%3Bx-amz-checksum-sha256&X-Amz-Signature=4c1197e004fcc66efffff300729136f84d24338f6a23e8bcfe17f0be4126ddae",
    );
}

#[test]
fn a_download_url_encodes_response_overrides_exactly_once() {
    let url = presign_url(
        &contract_creds("ap-southeast-3"),
        &Request {
            method: "GET",
            endpoint: "https://s3.example.com",
            path: "/bucket/blobs/a/b",
            query: &[
                (
                    "response-content-disposition",
                    "attachment; filename=\"r_sum_ (1).pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20(1).pdf",
                ),
                ("response-content-type", "application/pdf"),
            ],
            headers: &[],
        },
        Duration::from_secs(300),
        at(NOW),
    );
    expect_url(
        &url,
        "https://s3.example.com/bucket/blobs/a/b?response-content-disposition=attachment%3B%20filename%3D%22r_sum_%20%281%29.pdf%22%3B%20filename%2A%3DUTF-8%27%27r%25C3%25A9sum%25C3%25A9%2520%281%29.pdf&response-content-type=application%2Fpdf&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=contract-test%2F20261203%2Fap-southeast-3%2Fs3%2Faws4_request&X-Amz-Date=20261203T100000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=5ea936edf479d6cc7fbec7e0f5bac6b84f07c4e3163e9c775c299ad16f76c31f",
    );
}

fn header_map(headers: Vec<(String, String)>) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (name, value) in headers {
        assert_eq!(
            name,
            name.to_ascii_lowercase(),
            "header names are lowercase"
        );
        assert!(map.insert(name, value).is_none(), "duplicate header");
    }
    map
}

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[test]
fn a_server_side_copy_is_signed_with_its_copy_source() {
    let headers = header_map(sign_headers(
        &contract_creds("us-east-1"),
        &Request {
            method: "PUT",
            endpoint: "http://seaweedfs:8333",
            path: "/achilles-test/blobs/o/b/a",
            query: &[],
            headers: &[("x-amz-copy-source", "/achilles-test/uploads/o/b")],
        },
        at(NOW),
    ));
    let expected: BTreeMap<String, String> = [
        ("x-amz-date", "20261203T100000Z"),
        ("x-amz-content-sha256", EMPTY_SHA256),
        (
            "authorization",
            "AWS4-HMAC-SHA256 Credential=contract-test/20261203/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-copy-source;x-amz-date, Signature=18a2400cfd9c0263c5b46f0a3e3583481585c606946703b35b03ef58515412a5",
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    assert_eq!(headers, expected);
}

#[test]
fn a_server_side_head_is_signed() {
    let headers = header_map(sign_headers(
        &contract_creds("us-east-1"),
        &Request {
            method: "HEAD",
            endpoint: "http://seaweedfs:8333",
            path: "/achilles-test/uploads/o/b",
            query: &[],
            headers: &[],
        },
        at(NOW),
    ));
    assert_eq!(
        headers.get("authorization").map(String::as_str),
        Some(
            "AWS4-HMAC-SHA256 Credential=contract-test/20261203/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=2b1e4db62215dd50308bde5bf9ca33825be417c6af5b5095d5446c978b998a03"
        )
    );
    assert_eq!(
        headers.get("x-amz-content-sha256").map(String::as_str),
        Some(EMPTY_SHA256)
    );
    assert_eq!(headers.len(), 3);
}

#[test]
fn runs_of_spaces_in_a_signed_header_value_are_collapsed_before_signing() {
    // SigV4 "Trimall": the canonical value of `a  b` is `a b`; the header is still sent unchanged.
    let url = presign_url(
        &contract_creds("us-east-1"),
        &Request {
            method: "PUT",
            endpoint: "http://localhost:8333",
            path: "/achilles-test/uploads/o/b",
            query: &[],
            headers: &[
                ("content-type", "application/pdf"),
                (
                    "content-disposition",
                    "attachment; filename=\"a  b.pdf\"; filename*=UTF-8''a%20%20b.pdf",
                ),
                ("content-length", "3"),
            ],
        },
        Duration::from_secs(900),
        at(NOW),
    );
    expect_url(
        &url,
        "http://localhost:8333/achilles-test/uploads/o/b?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=contract-test%2F20261203%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261203T100000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=content-disposition%3Bcontent-length%3Bcontent-type%3Bhost&X-Amz-Signature=092d7e9e03393cfe6e8245c868bc38872814f2c124f860824925d2b27e9ed50b",
    );
}
