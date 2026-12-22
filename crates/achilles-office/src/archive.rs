//! The streaming ZIP safety guard shared by every Office import.
//!
//! The guard never trusts a ZIP header size. The Central Directory only lists entries; every
//! entry is then read through a [`CountingReader`] and the *actual* decompressed bytes are
//! counted cumulatively across the whole archive. An archive whose headers claim 10 bytes
//! while streaming megabytes is refused when the counter crosses the limit.
//!
//! Limits, all [`OfficeError::PayloadTooLarge`] (`413 payload_too_large`) unless noted:
//! compressed input over `max_compressed_bytes`; more than `max_entries` entries (2,000);
//! cumulative decompressed bytes over `max_decompressed_bytes`; and, once more than 1 MiB has
//! decompressed, a cumulative expansion ratio over 100:1 against the compressed input.
//! Unsafe entry paths (traversal, absolute, NUL) and corrupt archives are
//! [`OfficeError::Invalid`] (`400 invalid_request`); bytes that are not a ZIP at all are
//! [`OfficeError::UnsupportedMediaType`] (`415 unsupported_media_type`).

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
        let mut archive =
            zip::ZipArchive::new(Cursor::new(data)).map_err(|_| OfficeError::Invalid)?;
        if archive.len() > limits.max_entries {
            return Err(OfficeError::PayloadTooLarge);
        }
        let compressed_bytes = data.len() as u64;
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

fn check_totals(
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

/// Rejects absolute and traversing entry names: a leading `/` or `\`, a drive prefix, a `..`
/// segment on either separator, or a NUL byte. Names are archive-controlled input.
fn validate_entry_name(name: &str) -> Result<(), OfficeError> {
    if name.is_empty() || name.contains('\0') || name.starts_with('/') || name.starts_with('\\') {
        return Err(OfficeError::Invalid);
    }
    let bytes = name.as_bytes();
    if bytes.get(1) == Some(&b':') {
        return Err(OfficeError::Invalid);
    }
    for segment in name.split(['/', '\\']) {
        if segment == ".." {
            return Err(OfficeError::Invalid);
        }
    }
    Ok(())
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
