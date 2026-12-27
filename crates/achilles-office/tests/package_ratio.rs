//! A written package stays within the ratio the import guard allows.

#![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

use std::io::{Cursor, Write};

use achilles_office::archive::{MAX_EXPANSION_RATIO, RATIO_CHECK_MIN_DECOMPRESSED_BYTES};
use achilles_office::ooxml::package_write::PackageWriter;
use achilles_office::{OfficeError, OfficeFormat, SafeEntry, extract_safe_entries};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const KIB_64: usize = 64 * 1024;

fn package(parts: &[(String, Vec<u8>)]) -> PackageWriter {
    let mut writer = PackageWriter::new();
    for (name, data) in parts {
        writer
            .add_part(name, "application/xml", data.clone())
            .unwrap();
    }
    writer
}

/// One part of 2 MiB that deflates about a thousandfold.
fn uniform() -> Vec<(String, Vec<u8>)> {
    vec![("m/big.xml".to_owned(), vec![b'x'; 2 * 1024 * 1024])]
}

fn guarded(bytes: &[u8]) -> Result<Vec<SafeEntry>, OfficeError> {
    extract_safe_entries(bytes, OfficeFormat::Docx)
}

fn stored(bytes: &[u8]) -> Vec<String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
    (0..archive.len())
        .filter_map(|index| {
            let entry = archive.by_index(index).unwrap();
            (entry.compression() == CompressionMethod::Stored).then(|| entry.name().to_owned())
        })
        .collect()
}

/// The archive of these entries with every one deflated, as the writer makes it at first.
fn all_deflated(entries: &[SafeEntry]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for entry in entries {
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(zip::DateTime::default())
            .unix_permissions(0o644);
        zip.start_file(entry.name.as_str(), options).unwrap();
        zip.write_all(&entry.data).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn a_uniform_part_past_one_mebibyte_passes_the_guard() {
    let parts = uniform();
    let bytes = package(&parts).write(u64::MAX).unwrap();
    let entries = guarded(&bytes).unwrap();
    assert_eq!(entries.last().unwrap().data, parts[0].1);
    assert_eq!(stored(&bytes), ["m/big.xml"]);
}

#[test]
fn the_largest_parts_are_stored_until_they_are_enough() {
    let mut parts: Vec<(String, Vec<u8>)> = (0..150)
        .map(|at| (format!("m/{at}.xml"), vec![b'x'; KIB_64]))
        .collect();
    // One byte larger than the rest and last: it goes first, then the first of the equals.
    parts.push(("m/largest.xml".to_owned(), vec![b'x'; KIB_64 + 1]));
    let bytes = package(&parts).write(u64::MAX).unwrap();
    let total: usize = guarded(&bytes)
        .unwrap()
        .iter()
        .map(|entry| entry.data.len())
        .sum();
    // One stored part is not enough for this total, and two are.
    assert!((KIB_64 + 1) as u64 * MAX_EXPANSION_RATIO < total as u64);
    assert!((2 * KIB_64 + 1) as u64 * MAX_EXPANSION_RATIO >= total as u64);
    assert_eq!(stored(&bytes), ["m/0.xml", "m/largest.xml"]);
    assert!(bytes.len() < total / 10, "{}", bytes.len());
}

#[test]
fn a_package_the_guard_accepts_is_written_as_before() {
    // Past 1 MiB but no hundredfold, and a thousandfold but under 1 MiB.
    let mut state = 1_u32;
    let varied: Vec<u8> = (0..2 * 1024 * 1024)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            b'a' + (state >> 28) as u8
        })
        .collect();
    let small = vec![b'x'; usize::try_from(RATIO_CHECK_MIN_DECOMPRESSED_BYTES).unwrap() - 4096];
    for data in [varied, small] {
        let bytes = package(&[("m/part.xml".to_owned(), data)])
            .write(u64::MAX)
            .unwrap();
        assert_eq!(all_deflated(&guarded(&bytes).unwrap()), bytes);
    }
}

#[test]
fn the_second_write_stops_at_the_cap() {
    let length = package(&uniform()).write(u64::MAX).unwrap().len() as u64;
    assert!(package(&uniform()).write(length).is_ok());
    for cap in [length - 1, RATIO_CHECK_MIN_DECOMPRESSED_BYTES] {
        assert_eq!(
            package(&uniform()).write(cap),
            Err(OfficeError::PayloadTooLarge),
            "{cap}"
        );
    }
}

#[test]
fn a_package_written_twice_gives_the_same_bytes() {
    let bytes = package(&uniform()).write(u64::MAX).unwrap();
    assert!(guarded(&bytes).is_ok());
    assert_eq!(package(&uniform()).write(u64::MAX).unwrap(), bytes);
}
