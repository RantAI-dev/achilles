//! The streaming ZIP safety guard shared by every Office import.
//!
//! Before `zip` allocates anything, a pre-scan walks the *physical* Central Directory
//! (ZIP64-aware): every header is counted against the entry cap, and every name is validated
//! and checked for duplicates. Only then does the guard never trust a ZIP header size: every
//! entry is read through a [`CountingReader`] and the *actual* decompressed bytes are counted
//! cumulatively across the whole archive. An archive whose headers claim 10 bytes while
//! streaming megabytes is refused when the counter crosses the limit.
//!
//! Limits, all [`OfficeError::PayloadTooLarge`] (`413 payload_too_large`) unless noted:
//! compressed input over `max_compressed_bytes`; more than `max_entries` entries (2,000, a pptx
//! 5,000); cumulative decompressed bytes over `max_decompressed_bytes`; and, once more than 1 MiB
//! has decompressed, a cumulative expansion ratio over 100:1 against the compressed input.
//! Unsafe entry paths (traversal, absolute, NUL) and corrupt archives are
//! [`OfficeError::Invalid`] (`400 invalid_request`); bytes that are not a ZIP at all are
//! [`OfficeError::UnsupportedMediaType`] (`415 unsupported_media_type`).

use std::collections::HashSet;
use std::io::{Cursor, Read};

use achilles_blobs::sniff::detect_file;

use crate::error::OfficeError;
use crate::format::{OfficeFormat, ZipLimits};

/// The most an archive may expand past this many decompressed bytes before the ratio applies.
pub const RATIO_CHECK_MIN_DECOMPRESSED_BYTES: u64 = 1_048_576;
/// The most one compressed archive may expand, once the decompressed total passes 1 MiB.
pub const MAX_EXPANSION_RATIO: u64 = 100;

const READ_CHUNK_BYTES: usize = 64 * 1024;

/// One extracted entry: its validated name and its actual decompressed bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeEntry {
    pub name: String,
    pub data: Vec<u8>,
}

/// A reader that counts the bytes it yields, so callers judge actual streamed bytes.
pub struct CountingReader<R: Read> {
    inner: R,
    count: u64,
}

impl<R: Read> CountingReader<R> {
    #[must_use]
    pub fn new(inner: R) -> Self {
        Self { inner, count: 0 }
    }

    /// Bytes yielded so far.
    #[must_use]
    pub const fn count(&self) -> u64 {
        self.count
    }
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf)?;
        self.count = self.count.saturating_add(read as u64);
        Ok(read)
    }
}

/// An archive extracted under the guard, with its actual decompressed total.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeZipArchive {
    pub entries: Vec<SafeEntry>,
    pub total_decompressed_bytes: u64,
}

impl SafeZipArchive {
    /// Extracts every entry of `data` under `limits`, counting actual bytes as they stream.
    ///
    /// The entry count is refused here as well as from the header count, so an archive
    /// carrying more entries than the limit is `413` either way.
    pub fn open(data: &[u8], limits: ZipLimits) -> Result<Self, OfficeError> {
        if data.len() as u64 > limits.max_compressed_bytes {
            return Err(OfficeError::PayloadTooLarge);
        }
        let prescan_count = prescan_central_directory(data, &limits)?;
        let mut archive =
            zip::ZipArchive::new(Cursor::new(data)).map_err(|_| OfficeError::Invalid)?;
        // The pre-scan and `zip` must agree on the same footer bytes; a mismatch means the
        // crate deduplicated entries or read a different directory than the one scanned.
        if archive.len() != prescan_count {
            return Err(OfficeError::Invalid);
        }
        let compressed_bytes = data.len() as u64;
        let mut seen_decoded: HashSet<String> = HashSet::new();
        let mut entries = Vec::with_capacity(archive.len());
        let mut total_decompressed: u64 = 0;
        for index in 0..archive.len() {
            // The header count above already refused an over-limit archive; this keeps the
            // iterated count honest too. A zero cap (CSV) never reaches the ZIP path.
            if limits.max_entries > 0 && index >= limits.max_entries {
                return Err(OfficeError::PayloadTooLarge);
            }
            let mut entry = archive.by_index(index).map_err(|_| OfficeError::Invalid)?;
            let name = entry.name().to_owned();
            if !seen_decoded.insert(name.clone()) {
                return Err(OfficeError::Invalid);
            }
            validate_entry_name(&name)?;
            if entry.is_dir() {
                continue;
            }
            let mut counted = CountingReader::new(&mut entry);
            let mut bytes = Vec::new();
            let mut chunk = [0_u8; READ_CHUNK_BYTES];
            loop {
                let read = counted.read(&mut chunk).map_err(|_| OfficeError::Invalid)?;
                if read == 0 {
                    break;
                }
                let piece = chunk.get(..read).ok_or(OfficeError::Invalid)?;
                bytes.extend_from_slice(piece);
                total_decompressed = total_decompressed.saturating_add(read as u64);
                check_totals(total_decompressed, compressed_bytes, &limits)?;
            }
            entries.push(SafeEntry { name, data: bytes });
        }
        Ok(Self {
            entries,
            total_decompressed_bytes: total_decompressed,
        })
    }
}

/// Extracts a ZIP-format import (`docx`, `xlsx`, `pptx`) under the format preset.
///
/// Bytes that sniff as something else (or nothing) are `415 unsupported_media_type`; a ZIP
/// that starts like an archive but will not parse is `400 invalid_request`. For `csv` there
/// are no entries: the raw size is checked by [`check_raw_size`] and the result is empty.
pub fn extract_safe_entries(
    data: &[u8],
    format: OfficeFormat,
) -> Result<Vec<SafeEntry>, OfficeError> {
    if !format.is_zip() {
        check_raw_size(data, format)?;
        return Ok(Vec::new());
    }
    if detect_file(data) != Some("application/zip") {
        return Err(OfficeError::UnsupportedMediaType);
    }
    Ok(SafeZipArchive::open(data, format.limits())?.entries)
}

/// Checks raw (non-ZIP) input, CSV today, against the format's raw cap.
pub fn check_raw_size(data: &[u8], format: OfficeFormat) -> Result<(), OfficeError> {
    if data.len() as u64 > format.limits().max_compressed_bytes {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok(())
}

pub(crate) fn check_totals(
    total_decompressed: u64,
    compressed_bytes: u64,
    limits: &ZipLimits,
) -> Result<(), OfficeError> {
    if total_decompressed > limits.max_decompressed_bytes {
        return Err(OfficeError::PayloadTooLarge);
    }
    if total_decompressed > RATIO_CHECK_MIN_DECOMPRESSED_BYTES
        && total_decompressed > compressed_bytes.saturating_mul(MAX_EXPANSION_RATIO)
    {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok(())
}

/// Rejects absolute and traversing entry names: a leading `/`, any backslash, a Windows
/// drive prefix, a `.` or `..` segment, or a NUL byte. Names are archive-controlled input.
fn validate_entry_name(name: &str) -> Result<(), OfficeError> {
    if name.is_empty() || name.contains('\0') || name.contains('\\') || name.starts_with('/') {
        return Err(OfficeError::Invalid);
    }
    let bytes = name.as_bytes();
    if bytes.get(1) == Some(&b':') {
        return Err(OfficeError::Invalid);
    }
    for segment in name.split('/') {
        if segment == "." || segment == ".." {
            return Err(OfficeError::Invalid);
        }
    }
    Ok(())
}

const EOCD_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x05, 0x06];
const CD_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x01, 0x02];
const ZIP64_EOCD_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x06, 0x06];
const ZIP64_LOCATOR_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x06, 0x07];
const ZIP64_SENTINEL_U16: u16 = 0xFFFF;
const ZIP64_SENTINEL_U32: u32 = 0xFFFF_FFFF;
/// EOCD is 22 bytes plus a comment of at most 65,535 bytes.
const EOCD_SCAN_WINDOW: usize = 22 + 65_535;
const CD_HEADER_FIXED_BYTES: u64 = 46;

/// Walks the physical Central Directory before `zip` sees the archive. The declared entry
/// count is refused over the cap first (`413`, before any walk or allocation), the directory
/// must end exactly at the footer the location parse found, the physical header count must
/// equal the declared count, and every raw and Unicode-path (`0x7075`) name must be valid
/// and unique (`400`). Both passes use only checked offsets into `data`. Returns the
/// physical header count for the parity check against `zip` in [`SafeZipArchive::open`].
pub(crate) fn prescan_central_directory(
    data: &[u8],
    limits: &ZipLimits,
) -> Result<usize, OfficeError> {
    let (cd_offset, cd_size, declared_entries, footer_start) = central_directory_location(data)?;
    if limits.max_entries > 0
        && declared_entries > u64::try_from(limits.max_entries).unwrap_or(u64::MAX)
    {
        return Err(OfficeError::PayloadTooLarge);
    }
    let cd_end = cd_offset.checked_add(cd_size).ok_or(OfficeError::Invalid)?;
    if cd_end != footer_start {
        return Err(OfficeError::Invalid);
    }
    let mut count: usize = 0;
    let mut pos = cd_offset;
    while pos < cd_end {
        pos = next_cd_header(data, pos, cd_end)?;
        count += 1;
        if limits.max_entries > 0 && count > limits.max_entries {
            return Err(OfficeError::PayloadTooLarge);
        }
    }
    if pos != cd_end || count as u64 != declared_entries {
        return Err(OfficeError::Invalid);
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut pos = cd_offset;
    while pos < cd_end {
        let header = byte_slice(data, pos, CD_HEADER_FIXED_BYTES)?;
        if header.get(..4) != Some(CD_SIGNATURE.as_slice()) {
            return Err(OfficeError::Invalid);
        }
        let name_len = u64::from(u16_le(header, 28)?);
        let extra_len = u64::from(u16_le(header, 30)?);
        let name_start = pos + CD_HEADER_FIXED_BYTES;
        let name_bytes = byte_slice(data, name_start, name_len)?;
        let name = std::str::from_utf8(name_bytes).map_err(|_| OfficeError::Invalid)?;
        validate_entry_name(name)?;
        let extra_start = name_start + name_len;
        let unicode_names = unicode_path_names(data, extra_start, extra_len)?;
        for unicode in &unicode_names {
            // A Unicode path equal to this entry's own raw name is the same name stated
            // twice, not a duplicate; equal to any other entry's name is an override.
            if *unicode != name && seen.contains(unicode) {
                return Err(OfficeError::Invalid);
            }
        }
        if !seen.insert(name.to_owned()) {
            return Err(OfficeError::Invalid);
        }
        for unicode in unicode_names {
            seen.insert(unicode);
        }
        pos = next_cd_header(data, pos, cd_end)?;
    }
    Ok(count)
}

/// The Info-ZIP Unicode Path Extra Field (`0x7075`, version 1) names in one header's extra
/// field, each validated like a raw name. Malformed chunks and invalid UTF-8 are refused;
/// a non-version-1 field carries no name this guard honours.
fn unicode_path_names(
    data: &[u8],
    extra_start: u64,
    extra_len: u64,
) -> Result<Vec<String>, OfficeError> {
    let extra = byte_slice(data, extra_start, extra_len)?;
    let mut names = Vec::new();
    let mut pos: usize = 0;
    while pos < extra.len() {
        let id = u16_le(extra, pos)?;
        let len = usize::from(u16_le(extra, pos + 2)?);
        let chunk_start = pos + 4;
        let chunk_end = chunk_start.checked_add(len).ok_or(OfficeError::Invalid)?;
        let chunk = extra
            .get(chunk_start..chunk_end)
            .ok_or(OfficeError::Invalid)?;
        if id == UNICODE_PATH_EXTRA_ID {
            if len < 5 {
                return Err(OfficeError::Invalid);
            }
            if chunk.first() == Some(&1) {
                let path_bytes = chunk.get(5..).ok_or(OfficeError::Invalid)?;
                let path = std::str::from_utf8(path_bytes).map_err(|_| OfficeError::Invalid)?;
                validate_entry_name(path)?;
                names.push(path.to_owned());
            }
        }
        pos = chunk_end;
    }
    Ok(names)
}

const UNICODE_PATH_EXTRA_ID: u16 = 0x7075;

/// The offset just past the Central Directory header at `pos`, bounds-checked.
fn next_cd_header(data: &[u8], pos: u64, cd_end: u64) -> Result<u64, OfficeError> {
    let header = byte_slice(data, pos, CD_HEADER_FIXED_BYTES)?;
    if header.get(..4) != Some(CD_SIGNATURE.as_slice()) {
        return Err(OfficeError::Invalid);
    }
    let mut advance = CD_HEADER_FIXED_BYTES;
    for at in [28_usize, 30, 32] {
        advance = advance
            .checked_add(u64::from(u16_le(header, at)?))
            .ok_or(OfficeError::Invalid)?;
    }
    let next = pos.checked_add(advance).ok_or(OfficeError::Invalid)?;
    if next > cd_end {
        return Err(OfficeError::Invalid);
    }
    Ok(next)
}

/// Locates the Central Directory from the End of Central Directory record: `(offset, size,
/// declared entries, footer start)`, where footer start is the ZIP64 record's offset when
/// present, else the classic EOCD's. Only single-disk archives pass, in both the classic
/// and ZIP64 forms, so the directory the pre-scan walks is the only directory there is.
fn central_directory_location(data: &[u8]) -> Result<(u64, u64, u64, u64), OfficeError> {
    let eocd = find_eocd(data)?;
    let record = byte_slice(data, eocd, 22)?;
    let disk_number = u16_le(record, 4)?;
    let cd_start_disk = u16_le(record, 6)?;
    let entries_on_this_disk = u16_le(record, 8)?;
    let total_entries = u16_le(record, 10)?;
    let cd_size = u32_le(record, 12)?;
    let cd_offset = u32_le(record, 16)?;
    if disk_number != 0 || cd_start_disk != 0 || entries_on_this_disk != total_entries {
        return Err(OfficeError::Invalid);
    }
    let needs_zip64 = total_entries == ZIP64_SENTINEL_U16
        || cd_size == ZIP64_SENTINEL_U32
        || cd_offset == ZIP64_SENTINEL_U32;
    if !needs_zip64 {
        return Ok((
            u64::from(cd_offset),
            u64::from(cd_size),
            u64::from(total_entries),
            eocd,
        ));
    }
    let locator = eocd.checked_sub(20).ok_or(OfficeError::Invalid)?;
    let locator_bytes = byte_slice(data, locator, 20)?;
    if locator_bytes.get(..4) != Some(ZIP64_LOCATOR_SIGNATURE.as_slice())
        || u32_le(locator_bytes, 4)? != 0
        || u32_le(locator_bytes, 16)? != 1
    {
        return Err(OfficeError::Invalid);
    }
    let zip64_offset = u64_le(locator_bytes, 8)?;
    let zip64 = byte_slice(data, zip64_offset, 56)?;
    if zip64.get(..4) != Some(ZIP64_EOCD_SIGNATURE.as_slice()) {
        return Err(OfficeError::Invalid);
    }
    let record_size = u64_le(zip64, 4)?;
    let record_end = zip64_offset
        .checked_add(12)
        .and_then(|start| start.checked_add(record_size))
        .ok_or(OfficeError::Invalid)?;
    if record_size < 44 || record_end > locator {
        return Err(OfficeError::Invalid);
    }
    let entries_on_disk64 = u64_le(zip64, 24)?;
    let total_entries64 = u64_le(zip64, 32)?;
    if u32_le(zip64, 16)? != 0 || u32_le(zip64, 20)? != 0 || entries_on_disk64 != total_entries64 {
        return Err(OfficeError::Invalid);
    }
    Ok((
        u64_le(zip64, 48)?,
        u64_le(zip64, 40)?,
        total_entries64,
        zip64_offset,
    ))
}

/// Finds the End of Central Directory record: the last signature whose comment length lands
/// exactly on the end of the input, so a signature inside a comment cannot pose as the record.
fn find_eocd(data: &[u8]) -> Result<u64, OfficeError> {
    if data.len() < 22 {
        return Err(OfficeError::Invalid);
    }
    let window_start = data.len().saturating_sub(EOCD_SCAN_WINDOW);
    let window = data.get(window_start..).ok_or(OfficeError::Invalid)?;
    let mut search_end = window.len();
    while let Some(relative) = find_last(window.get(..search_end).unwrap_or(&[]), &EOCD_SIGNATURE) {
        let pos = window_start + relative;
        // A legal comment may itself end with the signature bytes; a candidate too close
        // to the end to hold a record is skipped, not fatal, so scanning reaches the real one.
        if let Ok(record) = byte_slice(data, pos as u64, 22) {
            let comment_len = usize::from(u16_le(record, 20)?);
            if pos + 22 + comment_len == data.len() {
                return Ok(pos as u64);
            }
        }
        if relative == 0 {
            break;
        }
        search_end = relative;
    }
    Err(OfficeError::Invalid)
}

fn find_last(haystack: &[u8], needle: &[u8; 4]) -> Option<usize> {
    haystack
        .windows(4)
        .rposition(|window| window == needle.as_slice())
}

fn byte_slice(data: &[u8], start: u64, len: u64) -> Result<&[u8], OfficeError> {
    let start = usize::try_from(start).map_err(|_| OfficeError::Invalid)?;
    let len = usize::try_from(len).map_err(|_| OfficeError::Invalid)?;
    let end = start.checked_add(len).ok_or(OfficeError::Invalid)?;
    data.get(start..end).ok_or(OfficeError::Invalid)
}

fn u16_le(bytes: &[u8], at: usize) -> Result<u16, OfficeError> {
    let raw = bytes.get(at..at + 2).ok_or(OfficeError::Invalid)?;
    let pair: [u8; 2] = raw.try_into().map_err(|_| OfficeError::Invalid)?;
    Ok(u16::from_le_bytes(pair))
}

fn u32_le(bytes: &[u8], at: usize) -> Result<u32, OfficeError> {
    let raw = bytes.get(at..at + 4).ok_or(OfficeError::Invalid)?;
    let quad: [u8; 4] = raw.try_into().map_err(|_| OfficeError::Invalid)?;
    Ok(u32::from_le_bytes(quad))
}

fn u64_le(bytes: &[u8], at: usize) -> Result<u64, OfficeError> {
    let raw = bytes.get(at..at + 8).ok_or(OfficeError::Invalid)?;
    let octets: [u8; 8] = raw.try_into().map_err(|_| OfficeError::Invalid)?;
    Ok(u64::from_le_bytes(octets))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    const MIB: u64 = 1_048_576;

    #[test]
    fn counting_reader_counts_actual_bytes() {
        let mut reader = CountingReader::new(Cursor::new(b"hello world".to_vec()));
        let mut buf = [0_u8; 5];
        let mut seen = Vec::new();
        loop {
            let read = reader.read(&mut buf).unwrap();
            if read == 0 {
                break;
            }
            seen.extend_from_slice(buf.get(..read).unwrap());
            assert_eq!(reader.count() as usize, seen.len());
        }
        assert_eq!(seen, b"hello world");
        assert_eq!(reader.count(), 11);
    }

    #[test]
    fn unsafe_entry_names_are_refused() {
        for bad in [
            "../evil.xml",
            "word/../../evil.xml",
            "/abs.xml",
            "\\abs.xml",
            "word\\..\\evil.xml",
            "..\\evil.xml",
            "word\\document.xml",
            "word/./document.xml",
            "./document.xml",
            "C:/evil.xml",
            "C:\\evil.xml",
            "evil\0.xml",
            "",
        ] {
            assert_eq!(
                validate_entry_name(bad),
                Err(OfficeError::Invalid),
                "{bad:?}"
            );
        }
        for good in ["word/document.xml", "[Content_Types].xml", "a/b/c.bin"] {
            assert!(validate_entry_name(good).is_ok(), "{good:?}");
        }
    }

    #[test]
    fn ratio_and_size_totals_are_enforced() {
        let limits = OfficeFormat::Xlsx.limits();
        // 2 MiB decompressed from a 1 KiB compressed input breaks the 100:1 ratio.
        assert_eq!(
            check_totals(2 * MIB, 1024, &limits),
            Err(OfficeError::PayloadTooLarge)
        );
        // Below 1 MiB the ratio does not apply yet.
        assert!(check_totals(MIB, 1024, &limits).is_ok());
        // At exactly 100:1 past 1 MiB is allowed; one byte over is not.
        assert!(check_totals(100 * MIB, MIB, &limits).is_ok());
        assert_eq!(
            check_totals(100 * MIB + 1, MIB, &limits),
            Err(OfficeError::PayloadTooLarge)
        );
        let docx = OfficeFormat::Docx.limits();
        assert_eq!(
            check_totals(docx.max_decompressed_bytes + 1, 1 << 20, &docx),
            Err(OfficeError::PayloadTooLarge)
        );
    }
}
