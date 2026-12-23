#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The multipart calls of the S3 store, against the strict R2 mock.

#[path = "support/r2_mock.rs"]
mod r2_mock;

use std::time::{Duration, SystemTime};

use achilles_blobs::multipart::{PART_SIZE, PartTarget, part_count, part_length, presign_part_url};
use achilles_blobs::{
    BoxFuture, CompletedPart, ObjectStore, S3ObjectStore, StoreError, StoredPart, UploadMarker,
    VerifiedObject,
};
use r2_mock::{Message, Options, R2Mock, send};

const DISPOSITION: &str = "attachment; filename=\"a.bin\"; filename*=UTF-8''a.bin";
const TYPE: &str = "application/octet-stream";

async fn mock(options: Options) -> (R2Mock, S3ObjectStore) {
    let mock = R2Mock::start(options).await;
    let store = S3ObjectStore::new(&mock.config()).unwrap();
    (mock, store)
}

/// Small parts, so that a test need not move megabytes.
fn small() -> Options {
    Options {
        min_part_size: 4,
        ..Options::default()
    }
}

async fn create(store: &S3ObjectStore, key: &str) -> String {
    store
        .create_multipart(key, TYPE, DISPOSITION)
        .await
        .unwrap()
}

fn url(mock: &R2Mock, key: &str, id: &str, part_number: u32, length: usize) -> String {
    presign_part_url(
        &mock.credentials(),
        &mock.config(),
        &PartTarget {
            key,
            upload_id: id,
            part_number,
            length: length as u64,
        },
        Duration::from_secs(60),
        SystemTime::now(),
    )
}

async fn upload(mock: &R2Mock, key: &str, id: &str, number: u32, body: &[u8]) -> CompletedPart {
    let url = url(mock, key, id, number, body.len());
    let answer = send("PUT", &url, &[], body).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    CompletedPart {
        part_number: number,
        etag: answer.header("etag").unwrap().to_owned(),
    }
}

#[tokio::test]
async fn a_multipart_upload_becomes_one_object_with_the_headers_of_the_create() {
    let (mock, store) = mock(small()).await;
    let id = create(&store, "blobs/o/a").await;
    let first = upload(&mock, "blobs/o/a", &id, 1, b"abcdefgh").await;
    let second = upload(&mock, "blobs/o/a", &id, 2, b"ij").await;
    let listed = store.list_parts("blobs/o/a", &id).await.unwrap();
    assert_eq!(
        listed,
        [(&first, 8), (&second, 2)].map(|(part, size)| StoredPart {
            part_number: part.part_number,
            etag: part.etag.clone(),
            size,
        })
    );
    let parts = [first, second];
    store
        .complete_multipart("blobs/o/a", &id, &parts)
        .await
        .unwrap();
    let object = mock.object("blobs/o/a").unwrap();
    assert_eq!(object.bytes, b"abcdefghij");
    assert_eq!(object.content_type.as_deref(), Some(TYPE));
    assert_eq!(object.content_disposition.as_deref(), Some(DISPOSITION));
    assert_eq!(store.head("blobs/o/a").await, Ok(Some(10)));
    assert_eq!(
        store.complete_multipart("blobs/o/a", &id, &parts).await,
        Err(StoreError::NoSuchUpload)
    );
    assert_eq!(
        store.list_parts("blobs/o/a", &id).await,
        Err(StoreError::NoSuchUpload)
    );
}

#[tokio::test]
async fn create_sends_content_length_zero() {
    let (mock, store) = mock(Options::default()).await;
    create(&store, "blobs/o/a").await;
    let sent = mock.requests().remove(0).to_ascii_lowercase();
    assert!(
        sent.starts_with("post /r2-mock/blobs/o/a?uploads= "),
        "{sent}"
    );
    assert!(sent.contains("content-length: 0"), "{sent}");
    assert!(sent.contains(&format!("content-type: {TYPE}")), "{sent}");
    assert!(
        sent.contains(&format!(
            "content-disposition: {}",
            DISPOSITION.to_ascii_lowercase()
        )),
        "{sent}"
    );
    assert!(
        sent.contains("signedheaders=content-disposition;content-type;host;"),
        "both headers are signed: {sent}"
    );
}

#[tokio::test]
async fn unequal_parts_are_refused_by_the_r2_mock() {
    let (mock, store) = mock(small()).await;
    let id = create(&store, "k").await;
    let parts = [
        upload(&mock, "k", &id, 1, b"aaaaaaaa").await,
        upload(&mock, "k", &id, 2, b"bbbbbb").await,
        upload(&mock, "k", &id, 3, b"cc").await,
    ];
    let complete = |parts: Vec<CompletedPart>| {
        let (store, id) = (&store, &id);
        async move { store.complete_multipart("k", id, &parts).await }
    };
    assert_eq!(
        complete(parts.to_vec()).await,
        Err(StoreError::InvalidParts)
    );

    let small_first = upload(&mock, "k", &id, 1, b"a").await;
    let refused = complete(vec![small_first.clone(), parts[2].clone()]).await;
    assert_eq!(refused, Err(StoreError::InvalidParts));

    // The ETag of the replaced part 1, then a part that was never sent.
    let stale = complete(vec![parts[0].clone(), parts[2].clone()]).await;
    assert_eq!(stale, Err(StoreError::InvalidParts));
    let missing = CompletedPart {
        part_number: 4,
        etag: "\"a&b<c>\"".to_owned(),
    };
    assert_eq!(complete(vec![missing]).await, Err(StoreError::InvalidParts));
    assert_eq!(
        mock.error_codes(),
        [
            "InvalidArgument",
            "EntityTooSmall",
            "InvalidPart",
            "InvalidPart"
        ]
    );
    assert_eq!(complete(Vec::new()).await, Err(StoreError::InvalidParts));
    assert_eq!(mock.unfinished(), std::slice::from_ref(&id));
}

#[tokio::test]
async fn complete_refuses_more_parts_than_s3_takes() {
    let (mock, store) = mock(Options::default()).await;
    let parts: Vec<_> = (1..=10_001)
        .map(|part_number| CompletedPart {
            part_number,
            etag: "\"e\"".to_owned(),
        })
        .collect();
    let refused = store.complete_multipart("k", "id", &parts).await;
    assert_eq!(refused, Err(StoreError::InvalidParts));
    assert!(mock.error_codes().is_empty(), "the request was sent");
    // 10,000 parts reach the store, which does not know the upload.
    let sent = store.complete_multipart("k", "id", &parts[..10_000]).await;
    assert_eq!(sent, Err(StoreError::NoSuchUpload));
}

#[tokio::test]
async fn complete_with_error_body_in_200_is_an_error() {
    let (mock, store) = mock(Options::default()).await;
    let parts = [CompletedPart {
        part_number: 1,
        etag: "\"e\"".to_owned(),
    }];
    let answer = async |body: &str| {
        mock.answer_next(200, body);
        store.complete_multipart("k", "id", &parts).await
    };
    let error = |code: &str| format!("<?xml version=\"1.0\"?>\n<Error><Code>{code}</Code></Error>");
    assert!(matches!(
        answer(&error("InternalError")).await,
        Err(StoreError::Upstream(_))
    ));
    assert_eq!(
        answer(&error("InvalidPartOrder")).await,
        Err(StoreError::InvalidParts)
    );
    assert_eq!(
        answer(&error("NoSuchUpload")).await,
        Err(StoreError::NoSuchUpload)
    );
    for neither in ["", "<html></html>", "<CompleteMultipartUploadResult>"] {
        assert!(
            matches!(answer(neither).await, Err(StoreError::Upstream(_))),
            "{neither}"
        );
    }
}

#[tokio::test]
async fn abort_twice_is_success_on_404_and_204() {
    let (mock, store) = mock(Options::default()).await;
    let id = create(&store, "k").await;
    store.abort_multipart("k", &id).await.unwrap();
    assert!(mock.unfinished().is_empty());
    // R2 answers 404 NoSuchUpload the second time, SeaweedFS 204.
    store.abort_multipart("k", &id).await.unwrap();
    assert_eq!(mock.error_codes(), ["NoSuchUpload"]);
    mock.answer_next(204, "");
    store.abort_multipart("k", &id).await.unwrap();

    for body in ["<Error><Code>InternalError</Code></Error>", "<Error>"] {
        mock.answer_next(200, body);
        assert!(
            matches!(
                store.abort_multipart("k", &id).await,
                Err(StoreError::Upstream(_))
            ),
            "{body}"
        );
    }
    for body in ["<Error><Code>NoSuchBucket</Code></Error>", ""] {
        mock.answer_next(404, body);
        assert!(
            matches!(
                store.abort_multipart("k", &id).await,
                Err(StoreError::Upstream(_))
            ),
            "{body}"
        );
    }
}

#[tokio::test]
async fn an_empty_or_oversized_upload_id_is_never_sent() {
    let (mock, store) = mock(Options::default()).await;
    for id in [String::new(), "x".repeat(2_049)] {
        assert!(store.abort_multipart("k", &id).await.is_err());
        assert!(store.list_parts("k", &id).await.is_err());
        assert!(store.complete_multipart("k", &id, &[]).await.is_err());
    }
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn list_parts_takes_the_newest_of_a_repeated_part() {
    let (mock, store) = mock(Options::default()).await;
    let part = |number: u32, time: &str, etag: &str| {
        format!(
            "<Part><ETag>&#34;{etag}&#34;</ETag><LastModified>2026-12-23T10:00:{time}Z</LastModified>\
             <PartNumber>{number}</PartNumber><Size>3</Size></Part>"
        )
    };
    // As SeaweedFS lists a part that was sent twice.
    let body = [
        part(2, "01", "only"),
        part(1, "05", "newer"),
        part(1, "04", "older"),
        part(3, "07", "tie-first"),
        part(3, "07", "tie-later"),
    ]
    .concat();
    mock.answer_next(
        200,
        &format!("<ListPartsResult><IsTruncated>false</IsTruncated>{body}</ListPartsResult>"),
    );
    let listed: Vec<(u32, String)> = store
        .list_parts("k", "id")
        .await
        .unwrap()
        .into_iter()
        .map(|part| (part.part_number, part.etag))
        .collect();
    assert_eq!(
        listed,
        [(1, "\"newer\""), (2, "\"only\""), (3, "\"tie-later\"")]
            .map(|(number, etag)| (number, etag.to_owned()))
    );
}

#[tokio::test]
async fn list_parts_follows_the_marker_for_ten_pages() {
    let (mock, store) = mock(Options {
        page_size: 1,
        ..Options::default()
    })
    .await;
    let id = create(&store, "k").await;
    for number in 1..=10 {
        upload(&mock, "k", &id, number, b"abc").await;
    }
    assert_eq!(store.list_parts("k", &id).await.unwrap().len(), 10);
    upload(&mock, "k", &id, 11, b"abc").await;
    assert!(matches!(
        store.list_parts("k", &id).await,
        Err(StoreError::Upstream(_))
    ));
}

#[tokio::test]
async fn list_uploads_pages_by_both_markers() {
    let (mock, store) = mock(Options {
        page_size: 2,
        ..Options::default()
    })
    .await;
    let mut expected = Vec::new();
    for key in ["blobs/a", "blobs/b", "blobs/b", "blobs/b", "blobs/c&d"] {
        expected.push((key.to_owned(), create(&store, key).await));
    }
    create(&store, "other/z").await;

    let mut seen = Vec::new();
    let mut after: Option<UploadMarker> = None;
    loop {
        let page = store
            .list_multipart_uploads("blobs/", after.as_ref())
            .await
            .unwrap();
        for upload in page.uploads {
            assert!(upload.initiated_ms.is_some());
            seen.push((upload.key, upload.upload_id));
        }
        let Some(next) = page.next else { break };
        after = Some(next);
    }
    assert_eq!(seen, expected);
    let requests = mock.requests();
    let last = requests.last().unwrap();
    assert!(last.contains("key-marker=blobs%2Fb"), "{last}");
    assert!(
        last.contains("upload-id-marker=upload%2B0004%2F%3D"),
        "{last}"
    );
}

#[tokio::test]
async fn list_uploads_reads_a_page_shaped_like_seaweedfs() {
    let (mock, store) = mock(Options::default()).await;
    mock.answer_next(
        200,
        "<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><KeyMarker></KeyMarker>\
         <NextUploadIdMarker>id-1</NextUploadIdMarker>\
         <Upload><Key>blobs/a</Key><UploadId>id-1</UploadId></Upload>\
         </ListMultipartUploadsResult>",
    );
    let page = store.list_multipart_uploads("blobs/", None).await.unwrap();
    assert_eq!(page.uploads[0].initiated_ms, None);
    let next = page.next.unwrap();
    assert_eq!((next.key.as_str(), next.upload_id.as_str()), ("", "id-1"));

    mock.answer_next(
        200,
        "<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>",
    );
    let end = store
        .list_multipart_uploads("blobs/", Some(&next))
        .await
        .unwrap();
    assert!(end.uploads.is_empty() && end.next.is_none());
    let sent = mock.requests().pop().unwrap();
    assert!(
        sent.contains("upload-id-marker=id-1")
            && !sent.contains("?key-marker")
            && !sent.contains("&key-marker"),
        "{sent}"
    );
}

#[tokio::test]
async fn part_with_a_wrong_length_is_refused() {
    let (mock, store) = mock(Options::default()).await;
    let id = create(&store, "k").await;
    let url = url(&mock, "k", &id, 1, 10);
    for wrong in [&b"123456789"[..], b"12345678901"] {
        let answer = send("PUT", &url, &[], wrong).await;
        assert_eq!(answer.status, 403, "{} bytes", wrong.len());
    }
    let answer = send("PUT", &url, &[], b"1234567890").await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.header("access-control-allow-origin"), Some("*"));
}

#[tokio::test]
async fn an_expired_part_url_is_refused_without_a_cors_header() {
    let (mock, store) = mock(Options::default()).await;
    let id = create(&store, "k").await;
    let url = presign_part_url(
        &mock.credentials(),
        &mock.config(),
        &PartTarget {
            key: "k",
            upload_id: &id,
            part_number: 1,
            length: 1,
        },
        Duration::from_secs(60),
        SystemTime::now() - Duration::from_secs(120),
    );
    let answer: Message = send("PUT", &url, &[], b"x").await;
    assert_eq!(answer.status, 403);
    assert_eq!(answer.header("access-control-allow-origin"), None);
}

#[tokio::test]
async fn the_mock_can_delay_drop_and_fail_answers() {
    let (mock, store) = mock(Options::default()).await;
    mock.unavailable_for(1);
    assert!(matches!(
        store.create_multipart("k", TYPE, DISPOSITION).await,
        Err(StoreError::Upstream(_))
    ));
    assert!(mock.unfinished().is_empty());

    mock.drop_next_answers(1);
    assert!(matches!(
        store.create_multipart("k", TYPE, DISPOSITION).await,
        Err(StoreError::Upstream(_))
    ));
    assert_eq!(mock.unfinished().len(), 1, "the work was done");

    mock.delay_answers(Duration::from_secs(30));
    let call = store.create_multipart("k", TYPE, DISPOSITION);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), call)
            .await
            .is_err()
    );
}

#[test]
fn parts_are_equal_except_the_last() {
    assert_eq!(part_count(0), 0);
    assert_eq!(part_length(0, 1), None);
    for (size, count, last) in [
        (1, 1, 1),
        (PART_SIZE, 1, PART_SIZE),
        (PART_SIZE + 1, 2, 1),
        (3 * PART_SIZE, 3, PART_SIZE),
    ] {
        assert_eq!(part_count(size), count, "{size}");
        assert_eq!(part_length(size, count), Some(last), "{size}");
        for number in 1..count {
            assert_eq!(part_length(size, number), Some(PART_SIZE), "{size}");
        }
        assert_eq!(part_length(size, 0), None);
        assert_eq!(part_length(size, count + 1), None);
    }
}

struct PlainStore;

impl ObjectStore for PlainStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn a_store_without_multipart_support_says_so() {
    let unsupported = |err: StoreError| matches!(err, StoreError::Upstream(cause) if cause.ends_with("is not supported by this object store"));
    let store = PlainStore;
    assert!(unsupported(
        store
            .create_multipart("k", TYPE, "inline")
            .await
            .unwrap_err()
    ));
    assert!(unsupported(
        store.complete_multipart("k", "i", &[]).await.unwrap_err()
    ));
    assert!(unsupported(
        store.abort_multipart("k", "i").await.unwrap_err()
    ));
    assert!(unsupported(store.list_parts("k", "i").await.unwrap_err()));
    assert!(unsupported(
        store.list_multipart_uploads("p", None).await.unwrap_err()
    ));
}
