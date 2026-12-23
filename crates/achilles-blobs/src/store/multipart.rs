//! The S3 multipart calls of [`S3ObjectStore`] and the types they hand out.

use std::collections::BTreeMap;

use bytes::Bytes;
use http::{Method, StatusCode};
use hyper::body::Incoming;

use super::list::{
    extract_blocks, extract_is_truncated, extract_leaf_text, extract_root_inner,
    parse_iso8601_utc_ms, unescape_xml,
};
use super::{
    MAX_ERROR_BODY_BYTES, MAX_LIST_BODY_BYTES, S3ObjectStore, StoreError, extract_s3_error_code,
    read_bounded_body, read_xml_body,
};

/// S3 upload ids are opaque, so this is the only shape asked of one.
const MAX_UPLOAD_ID_BYTES: usize = 2_048;
const MAX_PART_PAGES: usize = 10;
/// The most parts S3 takes for one object.
const MAX_PARTS: usize = 10_000;

/// One part named to complete an upload, with the ETag S3 gave for it, quotes included.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedPart {
    pub part_number: u32,
    pub etag: String,
}

/// One part S3 holds for an unfinished upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPart {
    pub part_number: u32,
    pub etag: String,
    pub size: u64,
}

/// Where the next page of [`super::ObjectStore::list_multipart_uploads`] starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadMarker {
    /// Empty when the store pages by upload id alone, as SeaweedFS does.
    pub key: String,
    pub upload_id: String,
}

/// A multipart upload that was neither completed nor aborted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnfinishedUpload {
    pub key: String,
    /// Some stores (R2) write a new id for the same upload in every answer, so compare keys,
    /// never ids.
    pub upload_id: String,
    /// `None` from SeaweedFS, which does not say.
    pub initiated_ms: Option<i64>,
}

/// One page of unfinished uploads; `next` is `None` on the last one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadsPage {
    pub uploads: Vec<UnfinishedUpload>,
    pub next: Option<UploadMarker>,
}

impl S3ObjectStore {
    pub(super) async fn create_multipart_inner(
        &self,
        key: &str,
        content_type: &str,
        content_disposition: &str,
    ) -> Result<String, StoreError> {
        let res = self
            .send_signed_body(
                Method::POST,
                &self.object_path(key),
                &[("uploads", "")],
                // S3 keeps both from this call; the parts and the completion carry neither.
                &[
                    ("content-type", content_type),
                    ("content-disposition", content_disposition),
                ],
                Bytes::new(),
            )
            .await?;
        let body = success_body("CreateMultipartUpload", res).await?;
        let inner = extract_root_inner(as_text(&body)?, "InitiateMultipartUploadResult")?;
        upload_id(required(inner, "UploadId")?)
    }

    pub(super) async fn complete_multipart_inner(
        &self,
        key: &str,
        id: &str,
        parts: &[CompletedPart],
    ) -> Result<(), StoreError> {
        check_upload_id(id)?;
        if parts.is_empty() || parts.len() > MAX_PARTS {
            return Err(StoreError::InvalidParts);
        }
        let xml = Bytes::from(complete_xml(parts));
        let length = xml.len().to_string();
        let res = self
            .send_signed_body(
                Method::POST,
                &self.object_path(key),
                &[("uploadId", id)],
                &[
                    ("content-type", "application/xml"),
                    ("content-length", &length),
                ],
                xml,
            )
            .await?;
        let status = res.status();
        let body = success_body("CompleteMultipartUpload", res).await?;
        // S3 may answer 200 and put the failure in the body.
        if extract_root_inner(as_text(&body)?, "CompleteMultipartUploadResult").is_ok() {
            return Ok(());
        }
        Err(refusal("CompleteMultipartUpload", status, &body))
    }

    pub(super) async fn abort_multipart_inner(
        &self,
        key: &str,
        id: &str,
    ) -> Result<(), StoreError> {
        check_upload_id(id)?;
        let res = self
            .send_signed_query(
                Method::DELETE,
                &self.object_path(key),
                &[("uploadId", id)],
                &[],
            )
            .await?;
        let status = res.status();
        let body = read_bounded_body(res.into_body(), MAX_ERROR_BODY_BYTES).await?;
        // S3 aborts with an empty 204, so a body in a success can only be an error.
        if status.is_success() && body.trim_ascii().is_empty() {
            return Ok(());
        }
        match refusal("AbortMultipartUpload", status, &body) {
            StoreError::NoSuchUpload if status == StatusCode::NOT_FOUND => Ok(()),
            err => Err(err),
        }
    }

    pub(super) async fn list_parts_inner(
        &self,
        key: &str,
        id: &str,
    ) -> Result<Vec<StoredPart>, StoreError> {
        check_upload_id(id)?;
        let path = self.object_path(key);
        // By part number, with the time each was sent: SeaweedFS lists a part once per send.
        let mut parts: BTreeMap<u32, (i64, StoredPart)> = BTreeMap::new();
        let mut marker: Option<String> = None;
        for _ in 0..MAX_PART_PAGES {
            let mut query = vec![("uploadId", id)];
            if let Some(marker) = marker.as_deref() {
                query.push(("part-number-marker", marker));
            }
            let res = self
                .send_signed_query(Method::GET, &path, &query, &[])
                .await?;
            let body = success_body("ListParts", res).await?;
            let inner = extract_root_inner(as_text(&body)?, "ListPartsResult")?;
            for block in extract_blocks(inner, "Part")? {
                let (sent_ms, part) = parse_part(block)?;
                if parts
                    .get(&part.part_number)
                    .is_none_or(|(kept_ms, _)| sent_ms >= *kept_ms)
                {
                    parts.insert(part.part_number, (sent_ms, part));
                }
            }
            if !extract_is_truncated(inner)? {
                return Ok(parts.into_values().map(|(_, part)| part).collect());
            }
            marker = Some(number::<u32>(inner, "NextPartNumberMarker")?.to_string());
        }
        Err(StoreError::Upstream(format!(
            "ListParts went past {MAX_PART_PAGES} pages"
        )))
    }

    pub(super) async fn list_multipart_uploads_inner(
        &self,
        prefix: &str,
        after: Option<&UploadMarker>,
    ) -> Result<UploadsPage, StoreError> {
        let mut query = vec![("uploads", ""), ("prefix", prefix)];
        if let Some(after) = after {
            // SeaweedFS names no key marker and answers an empty page when sent one of its own
            // making, so only a marker the store gave is sent back.
            if !after.key.is_empty() {
                query.push(("key-marker", &after.key));
            }
            query.push(("upload-id-marker", &after.upload_id));
        }
        let res = self
            .send_signed_query(Method::GET, &self.bucket_path(), &query, &[])
            .await?;
        let body = success_body("ListMultipartUploads", res).await?;
        let page = parse_uploads(as_text(&body)?)?;
        if page.next.is_some() && page.next.as_ref() == after {
            return Err(StoreError::Upstream(
                "ListMultipartUploads repeated its marker".to_owned(),
            ));
        }
        Ok(page)
    }
}

/// The body of a 2xx answer; any other status becomes the error it stands for.
async fn success_body(
    operation: &str,
    res: http::Response<Incoming>,
) -> Result<Vec<u8>, StoreError> {
    let status = res.status();
    if status.is_success() {
        return read_xml_body(res.into_body(), MAX_LIST_BODY_BYTES).await;
    }
    let body = read_bounded_body(res.into_body(), MAX_ERROR_BODY_BYTES).await?;
    Err(refusal(operation, status, &body))
}

/// The error an S3 refusal stands for. Its cause is for the log, never for a client.
fn refusal(operation: &str, status: StatusCode, body: &[u8]) -> StoreError {
    match extract_s3_error_code(body) {
        Some("NoSuchUpload") => StoreError::NoSuchUpload,
        Some("InvalidPart" | "InvalidPartOrder" | "EntityTooSmall") => StoreError::InvalidParts,
        // R2's answer to parts of unequal size.
        Some("InvalidArgument") if operation == "CompleteMultipartUpload" => {
            StoreError::InvalidParts
        }
        Some(code) => StoreError::Upstream(format!("{operation} returned {status} {code}")),
        None => StoreError::Upstream(format!("{operation} returned {status}")),
    }
}

fn as_text(body: &[u8]) -> Result<&str, StoreError> {
    std::str::from_utf8(body)
        .map_err(|_| StoreError::Upstream("S3 XML was not valid UTF-8".to_owned()))
}

fn required<'a>(xml: &'a str, tag: &str) -> Result<&'a str, StoreError> {
    extract_leaf_text(xml, tag)?
        .ok_or_else(|| StoreError::Upstream(format!("S3 XML is missing {tag}")))
}

fn number<T: std::str::FromStr>(xml: &str, tag: &str) -> Result<T, StoreError> {
    required(xml, tag)?
        .trim()
        .parse()
        .map_err(|_| StoreError::Upstream(format!("S3 XML has an invalid {tag}")))
}

fn upload_id(raw: &str) -> Result<String, StoreError> {
    let id = unescape_xml(raw)?;
    check_upload_id(&id)?;
    Ok(id)
}

/// Guards the requests too: an empty `uploadId` must never turn an abort into an object delete.
fn check_upload_id(id: &str) -> Result<(), StoreError> {
    if id.is_empty() || id.len() > MAX_UPLOAD_ID_BYTES {
        return Err(StoreError::Upstream("invalid upload id".to_owned()));
    }
    Ok(())
}

fn complete_xml(parts: &[CompletedPart]) -> String {
    let mut xml = String::from("<CompleteMultipartUpload>");
    for part in parts {
        // Quotes stay as they are: they are part of the ETag and need no escape in element text.
        let etag = part
            .etag
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let number = part.part_number;
        xml.push_str(&format!(
            "<Part><PartNumber>{number}</PartNumber><ETag>{etag}</ETag></Part>"
        ));
    }
    xml.push_str("</CompleteMultipartUpload>");
    xml
}

fn parse_part(block: &str) -> Result<(i64, StoredPart), StoreError> {
    let sent_ms = parse_iso8601_utc_ms(required(block, "LastModified")?)?;
    Ok((
        sent_ms,
        StoredPart {
            part_number: number(block, "PartNumber")?,
            etag: unescape_xml(required(block, "ETag")?)?,
            size: number(block, "Size")?,
        },
    ))
}

fn parse_uploads(xml: &str) -> Result<UploadsPage, StoreError> {
    let inner = extract_root_inner(xml, "ListMultipartUploadsResult")?;
    let mut uploads = Vec::new();
    for block in extract_blocks(inner, "Upload")? {
        let key = unescape_xml(required(block, "Key")?)?;
        if key.is_empty() {
            return Err(StoreError::Upstream(
                "an upload had an empty Key".to_owned(),
            ));
        }
        uploads.push(UnfinishedUpload {
            key,
            upload_id: upload_id(required(block, "UploadId")?)?,
            initiated_ms: extract_leaf_text(block, "Initiated")?
                .map(parse_iso8601_utc_ms)
                .transpose()?,
        });
    }
    let next = if extract_is_truncated(inner)? {
        Some(UploadMarker {
            key: unescape_xml(extract_leaf_text(inner, "NextKeyMarker")?.unwrap_or_default())?,
            upload_id: upload_id(required(inner, "NextUploadIdMarker")?)?,
        })
    } else {
        None
    };
    Ok(UploadsPage { uploads, next })
}
