#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The streaming ZIP and XML safety guard: bombs, lying headers, entry floods, traversal,
//! and the committed Billion Laughs / XXE fixtures, standalone and packed in an archive.

use std::io::{Cursor, Write};

use achilles_office::archive::check_raw_size;
use achilles_office::format::{OfficeFormat, ZipLimits};
use achilles_office::{OfficeError, SafeZipArchive, extract_safe_entries, validate_xml};
use zip::write::SimpleFileOptions;

const BILLION_LAUGHS: &str = include_str!("fixtures/billion_laughs.xml");
const XXE: &str = include_str!("fixtures/xxe.xml");

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xEDB8_8320 & (0_u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

/// A stored (uncompressed) ZIP built byte by byte, for names `ZipWriter` would refuse.
fn stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        central.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        central.extend_from_slice(&20_u16.to_le_bytes());
        central.extend_from_slice(&20_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out
}

fn deflated_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, data) in entries {
        writer.start_file(*name, options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn valid_ooxml_like_archive_parses_and_each_xml_part_is_safe() {
    let document = b"<?xml version=\"1.0\"?><w:document><w:t>a &amp; b &#233;</w:t></w:document>";
    let bytes = deflated_zip(&[
        ("[Content_Types].xml", b"<Types/>".as_slice()),
        ("word/document.xml", document.as_slice()),
    ]);
    let entries = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap();
    assert_eq!(entries.len(), 2);
    for entry in &entries {
        validate_xml(&entry.data).unwrap();
    }
    let archive = SafeZipArchive::open(&bytes, OfficeFormat::Docx.limits()).unwrap();
    assert_eq!(archive.entries.len(), 2);
    assert_eq!(archive.total_decompressed_bytes, 8 + document.len() as u64);
}

#[test]
fn zip_bomb_over_the_expansion_ratio_is_refused_as_too_large() {
    let zeros = vec![0_u8; 2 * 1024 * 1024];
    let bytes = deflated_zip(&[("xl/worksheets/sheet1.xml", zeros.as_slice())]);
    assert!(bytes.len() < 100 * 1024, "fixture must actually compress");
    let err = extract_safe_entries(&bytes, OfficeFormat::Xlsx).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    assert_eq!(err.status(), 413);
    assert_eq!(err.code(), "payload_too_large");
}

#[test]
fn lying_central_directory_size_is_refused_by_the_streaming_counter() {
    let payload = vec![b'a'; 5_000];
    let mut bytes = stored_zip(&[("word/document.xml", payload.as_slice())]);
    // The Central Directory now claims 10 uncompressed bytes (field at CD offset +24).
    let cd_start = bytes
        .windows(4)
        .position(|window| window == [0x50, 0x4B, 0x01, 0x02])
        .unwrap();
    bytes[cd_start + 24..cd_start + 28].copy_from_slice(&10_u32.to_le_bytes());
    let limits = ZipLimits {
        max_compressed_bytes: 1_000_000,
        max_decompressed_bytes: 1_024,
        max_entries: 2_000,
    };
    let err = SafeZipArchive::open(&bytes, limits).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    assert_eq!(err.status(), 413);
    assert_eq!(err.code(), "payload_too_large");
}

/// A stored archive of `count` empty parts.
fn empty_parts(count: usize) -> Vec<u8> {
    let names: Vec<String> = (0..count).map(|at| format!("part{at}.xml")).collect();
    let entries: Vec<(&str, &[u8])> = names.iter().map(|name| (name.as_str(), &[][..])).collect();
    stored_zip(&entries)
}

/// The archive with `count` written in its footer as the number of its entries.
fn declaring(mut bytes: Vec<u8>, count: usize) -> Vec<u8> {
    let footer = bytes.len() - 22;
    let count = u16::try_from(count).unwrap().to_le_bytes();
    bytes[footer + 8..footer + 10].copy_from_slice(&count);
    bytes[footer + 10..footer + 12].copy_from_slice(&count);
    bytes
}

#[test]
fn each_format_refuses_one_entry_past_its_own_limit() {
    for (format, most) in [
        (OfficeFormat::Docx, 2_000),
        (OfficeFormat::Xlsx, 2_000),
        (OfficeFormat::Pptx, 5_000),
    ] {
        let entries = extract_safe_entries(&empty_parts(most), format).unwrap();
        assert_eq!(entries.len(), most, "{format:?}");
        let err = extract_safe_entries(&empty_parts(most + 1), format).unwrap_err();
        assert_eq!(err, OfficeError::PayloadTooLarge, "{format:?}");
        assert_eq!(err.status(), 413);
        assert_eq!(err.code(), "payload_too_large");
    }
}

#[test]
fn the_declared_count_and_the_counted_one_both_meet_the_limit_of_the_format() {
    for format in [OfficeFormat::Docx, OfficeFormat::Xlsx, OfficeFormat::Pptx] {
        let most = format.limits().max_entries;
        // Only the early check calls this too large: a walk finds one entry.
        let declared = declaring(empty_parts(1), most + 1);
        let err = extract_safe_entries(&declared, format).unwrap_err();
        assert_eq!(err, OfficeError::PayloadTooLarge, "{format:?} declared");
        // The footer stays inside the limit, so the walk has to refuse it.
        let counted = declaring(empty_parts(most + 1), most);
        let err = extract_safe_entries(&counted, format).unwrap_err();
        assert_eq!(err, OfficeError::PayloadTooLarge, "{format:?} counted");
    }
}

#[test]
fn path_traversal_entry_is_refused_as_invalid() {
    let bytes = stored_zip(&[("../evil.xml", b"<evil/>".as_slice())]);
    let err = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);
    assert_eq!(err.code(), "invalid_request");

    let backslash = stored_zip(&[("word\\..\\evil.xml", b"<evil/>".as_slice())]);
    let err = extract_safe_entries(&backslash, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);

    let separator = stored_zip(&[("word\\document.xml", b"<x/>".as_slice())]);
    let err = extract_safe_entries(&separator, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);

    let dot_segment = stored_zip(&[("word/./document.xml", b"<x/>".as_slice())]);
    let err = extract_safe_entries(&dot_segment, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);
}

#[test]
fn duplicate_entry_names_are_refused_as_invalid() {
    let bytes = stored_zip(&[
        ("word/document.xml", b"<a/>".as_slice()),
        ("word/document.xml", b"<b/>".as_slice()),
    ]);
    let err = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);
    assert_eq!(err.code(), "invalid_request");
}

#[test]
fn physical_count_over_the_cap_wins_over_duplicate_names() {
    let entries: Vec<(&str, &[u8])> = (0..2_001)
        .map(|_| ("word/document.xml", b"<x/>".as_slice()))
        .collect();
    let bytes = stored_zip(&entries);
    let err = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    assert_eq!(err.status(), 413);
    assert_eq!(err.code(), "payload_too_large");
}

#[test]
fn corrupt_zip_is_invalid_and_non_zip_is_unsupported() {
    let corrupt = b"PK\x03\x04not a real archive at all";
    let err = extract_safe_entries(corrupt, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);

    let text = b"just some text, definitely not a zip";
    let err = extract_safe_entries(text, OfficeFormat::Xlsx).unwrap_err();
    assert_eq!(err, OfficeError::UnsupportedMediaType);
    assert_eq!(err.status(), 415);
    assert_eq!(err.code(), "unsupported_media_type");

    let png = b"\x89PNG\r\n\x1a\nrest";
    let err = extract_safe_entries(png, OfficeFormat::Pptx).unwrap_err();
    assert_eq!(err, OfficeError::UnsupportedMediaType);
}

#[test]
fn both_attack_fixtures_are_refused_standalone() {
    for fixture in [BILLION_LAUGHS, XXE] {
        let err = validate_xml(fixture.as_bytes()).unwrap_err();
        assert_eq!(err, OfficeError::UnsafeXml);
        assert_eq!(err.status(), 400);
        assert_eq!(err.code(), "invalid_request");
    }
}

#[test]
fn both_attack_fixtures_are_refused_inside_every_zip_format() {
    for (fixture, entry_name) in [
        (XXE, "word/document.xml"),
        (BILLION_LAUGHS, "xl/sharedStrings.xml"),
        (XXE, "ppt/slides/slide1.xml"),
    ] {
        let format = match entry_name {
            name if name.starts_with("word/") => OfficeFormat::Docx,
            name if name.starts_with("xl/") => OfficeFormat::Xlsx,
            _ => OfficeFormat::Pptx,
        };
        let bytes = stored_zip(&[(entry_name, fixture.as_bytes())]);
        let entries = extract_safe_entries(&bytes, format).unwrap();
        assert_eq!(entries.len(), 1);
        let err = validate_xml(&entries[0].data).unwrap_err();
        assert_eq!(err, OfficeError::UnsafeXml, "{entry_name}");
        assert_eq!(err.status(), 400, "{entry_name}");
        assert_eq!(err.code(), "invalid_request", "{entry_name}");
    }
}

fn eocd_pos(bytes: &[u8]) -> usize {
    bytes
        .windows(4)
        .rposition(|window| window == [0x50, 0x4B, 0x05, 0x06])
        .unwrap()
}

fn patch_eocd(bytes: &mut [u8], field_offset: usize, value: &[u8]) {
    let at = eocd_pos(bytes) + field_offset;
    bytes[at..at + value.len()].copy_from_slice(value);
}

/// A one-entry stored archive whose classic EOCD is replaced by a ZIP64 footer declaring
/// `declared` entries over a directory that physically holds one.
fn zip64_declaring(declared: u64) -> Vec<u8> {
    let mut bytes = stored_zip(&[("word/document.xml", b"<x/>".as_slice())]);
    let classic = eocd_pos(&bytes);
    let cd_size = u32::from_le_bytes(bytes[classic + 12..classic + 16].try_into().unwrap());
    let cd_offset = u32::from_le_bytes(bytes[classic + 16..classic + 20].try_into().unwrap());
    bytes.truncate(classic);
    let zip64_offset = bytes.len() as u64;
    bytes.extend_from_slice(&0x0606_4B50_u32.to_le_bytes());
    bytes.extend_from_slice(&44_u64.to_le_bytes());
    bytes.extend_from_slice(&45_u16.to_le_bytes());
    bytes.extend_from_slice(&45_u16.to_le_bytes());
    bytes.extend_from_slice(&0_u32.to_le_bytes());
    bytes.extend_from_slice(&0_u32.to_le_bytes());
    bytes.extend_from_slice(&declared.to_le_bytes());
    bytes.extend_from_slice(&declared.to_le_bytes());
    bytes.extend_from_slice(&u64::from(cd_size).to_le_bytes());
    bytes.extend_from_slice(&u64::from(cd_offset).to_le_bytes());
    bytes.extend_from_slice(&0x0706_4B50_u32.to_le_bytes());
    bytes.extend_from_slice(&0_u32.to_le_bytes());
    bytes.extend_from_slice(&zip64_offset.to_le_bytes());
    bytes.extend_from_slice(&1_u32.to_le_bytes());
    bytes.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    bytes.extend_from_slice(&0_u16.to_le_bytes());
    bytes.extend_from_slice(&0_u16.to_le_bytes());
    bytes.extend_from_slice(&0xFFFF_u16.to_le_bytes());
    bytes.extend_from_slice(&0xFFFF_u16.to_le_bytes());
    bytes.extend_from_slice(&0xFFFF_FFFF_u32.to_le_bytes());
    bytes.extend_from_slice(&0xFFFF_FFFF_u32.to_le_bytes());
    bytes.extend_from_slice(&0_u16.to_le_bytes());
    bytes
}

#[test]
fn declared_count_over_the_cap_is_refused_before_any_walk() {
    // Classic footer: zero-sized directory claiming 40,000 entries.
    let mut classic = stored_zip(&[("word/document.xml", b"<x/>".as_slice())]);
    patch_eocd(&mut classic, 8, &40_000_u16.to_le_bytes());
    patch_eocd(&mut classic, 10, &40_000_u16.to_le_bytes());
    patch_eocd(&mut classic, 12, &0_u32.to_le_bytes());
    let err = extract_safe_entries(&classic, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    assert_eq!(err.status(), 413);

    // ZIP64 footer: 40,000,000 declared entries over one physical header.
    let zip64 = zip64_declaring(40_000_000);
    let err = extract_safe_entries(&zip64, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    assert_eq!(err.status(), 413);
    assert_eq!(err.code(), "payload_too_large");
}

#[test]
fn declared_count_mismatch_and_multi_disk_are_invalid() {
    // Directory covers one entry; the footer declares two.
    let mut mismatch = stored_zip(&[("word/document.xml", b"<x/>".as_slice())]);
    patch_eocd(&mut mismatch, 8, &2_u16.to_le_bytes());
    patch_eocd(&mut mismatch, 10, &2_u16.to_le_bytes());
    let err = extract_safe_entries(&mismatch, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);

    let mut multi_disk = stored_zip(&[("word/document.xml", b"<x/>".as_slice())]);
    patch_eocd(&mut multi_disk, 4, &1_u16.to_le_bytes());
    let err = extract_safe_entries(&multi_disk, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);
}

/// An archive whose first entry's Unicode Path field (0x7075, in the Central Directory
/// only) resolves to the second entry's raw name.
fn unicode_override_zip() -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    let unicode_path = b"word/document.xml";
    for (index, (name, path)) in [
        ("a.xml", Some(unicode_path.as_slice())),
        ("word/document.xml", None),
    ]
    .iter()
    .enumerate()
    {
        let _ = index;
        let data: &[u8] = b"<x/>";
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        let mut extra = Vec::new();
        if let Some(path) = path {
            extra.extend_from_slice(&0x7075_u16.to_le_bytes());
            extra.extend_from_slice(&((5 + path.len()) as u16).to_le_bytes());
            extra.push(1_u8);
            extra.extend_from_slice(&crc32(name.as_bytes()).to_le_bytes());
            extra.extend_from_slice(path);
        }
        central.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        central.extend_from_slice(&20_u16.to_le_bytes());
        central.extend_from_slice(&20_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&(extra.len() as u16).to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u16.to_le_bytes());
        central.extend_from_slice(&0_u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
        central.extend_from_slice(&extra);
    }
    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&2_u16.to_le_bytes());
    out.extend_from_slice(&2_u16.to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out
}

#[test]
fn unicode_path_override_of_another_entry_is_invalid() {
    let bytes = unicode_override_zip();
    let err = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap_err();
    assert_eq!(err, OfficeError::Invalid);
    assert_eq!(err.status(), 400);
    assert_eq!(err.code(), "invalid_request");
}

#[test]
fn csv_raw_size_cap_is_enforced() {
    assert!(check_raw_size(b"a,b,c", OfficeFormat::Csv).is_ok());
    let over = vec![b'x'; 10 * 1024 * 1024 + 1];
    let err = check_raw_size(&over, OfficeFormat::Csv).unwrap_err();
    assert_eq!(err, OfficeError::PayloadTooLarge);
    // CSV carries no ZIP entries; the size check is the whole guard for it here.
    assert!(
        extract_safe_entries(b"a,b", OfficeFormat::Csv)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn eocd_comment_ending_with_signature_bytes_still_opens() {
    let mut bytes = stored_zip(&[("word/document.xml", b"<x/>".as_slice())]);
    patch_eocd(&mut bytes, 20, &8_u16.to_le_bytes());
    bytes.extend_from_slice(b"PK\x05\x06tail");
    let entries = extract_safe_entries(&bytes, OfficeFormat::Docx).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "word/document.xml");
}
