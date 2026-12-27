//! A package read one entry at a time under the guard of [`crate::archive`], and written again with
//! only what a reader needs. So a second ZIP library sees bytes that were counted and checked, not
//! the file as it came.

use std::io::{Cursor, Read, Write};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::archive::{check_totals, prescan_central_directory};
use crate::error::OfficeError;
use crate::format::ZipLimits;
use crate::xml::validate_xml;

/// An archive whose entry names have passed the guard. An entry that is not read is never
/// decompressed.
pub struct CheckedPackage<'a> {
    archive: ZipArchive<Cursor<&'a [u8]>>,
    limits: ZipLimits,
    compressed: u64,
    decompressed: u64,
}

impl<'a> CheckedPackage<'a> {
    /// # Errors
    ///
    /// [`OfficeError::UnsupportedMediaType`] for bytes that are no ZIP archive, and else as
    /// [`crate::SafeZipArchive::open`].
    pub fn open(data: &'a [u8], limits: ZipLimits) -> Result<Self, OfficeError> {
        if data.len() as u64 > limits.max_compressed_bytes {
            return Err(OfficeError::PayloadTooLarge);
        }
        if !data.starts_with(b"PK") {
            return Err(OfficeError::UnsupportedMediaType);
        }
        let count = prescan_central_directory(data, &limits)?;
        let archive = ZipArchive::new(Cursor::new(data)).map_err(|_| OfficeError::Invalid)?;
        if archive.len() != count {
            return Err(OfficeError::Invalid);
        }
        Ok(Self {
            archive,
            limits,
            compressed: data.len() as u64,
            decompressed: 0,
        })
    }

    /// The names of the entries, directories included.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.archive.file_names()
    }

    /// The XML of the entry `name`, `None` when the archive has none. Every read counts towards
    /// the limits, a second read of an entry too.
    ///
    /// # Errors
    ///
    /// As [`crate::SafeZipArchive::open`] and [`validate_xml`], whatever the entry is named.
    pub fn read(&mut self, name: &str) -> Result<Option<Vec<u8>>, OfficeError> {
        if self.archive.index_for_name(name).is_none() {
            return Ok(None);
        }
        let mut entry = self
            .archive
            .by_name(name)
            .map_err(|_| OfficeError::Invalid)?;
        let mut bytes = Vec::new();
        let mut chunk = [0_u8; 64 * 1024];
        loop {
            let read = entry.read(&mut chunk).map_err(|_| OfficeError::Invalid)?;
            if read == 0 {
                break;
            }
            self.decompressed = self.decompressed.saturating_add(read as u64);
            check_totals(self.decompressed, self.compressed, &self.limits)?;
            bytes.extend_from_slice(chunk.get(..read).ok_or(OfficeError::Invalid)?);
        }
        validate_xml(&bytes)?;
        Ok(Some(bytes))
    }
}

/// A ZIP archive of stored entries in memory.
pub struct StoredPackage(ZipWriter<Cursor<Vec<u8>>>);

impl Default for StoredPackage {
    fn default() -> Self {
        Self(ZipWriter::new(Cursor::new(Vec::new())))
    }
}

impl StoredPackage {
    /// # Errors
    ///
    /// [`OfficeError::Invalid`] for a name the package already holds.
    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<(), OfficeError> {
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        self.0
            .start_file(name, stored)
            .map_err(|_| OfficeError::Invalid)?;
        self.0.write_all(data).map_err(|_| OfficeError::Invalid)
    }

    /// # Errors
    ///
    /// [`OfficeError::Internal`] when the archive cannot be closed.
    pub fn finish(self) -> Result<Vec<u8>, OfficeError> {
        let written = self.0.finish().map_err(|error| {
            OfficeError::Internal(format!("could not close a package: {error}"))
        })?;
        Ok(written.into_inner())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::OfficeFormat;

    fn zip(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut package = StoredPackage::default();
        for (name, content) in parts {
            package.add(name, content.as_bytes()).unwrap();
        }
        package.finish().unwrap()
    }

    #[test]
    fn an_entry_is_checked_when_it_is_read_whatever_its_name() {
        let data = zip(&[("a.bin", "<!DOCTYPE a><a/>"), ("b.xml", "<b/>")]);
        let mut package = CheckedPackage::open(&data, OfficeFormat::Xlsx.limits()).unwrap();
        assert_eq!(package.read("b.xml"), Ok(Some(b"<b/>".to_vec())));
        assert_eq!(package.read("c.xml"), Ok(None));
        assert_eq!(package.read("a.bin"), Err(OfficeError::UnsafeXml));
    }

    #[test]
    fn reads_add_up_to_the_limit() {
        let data = zip(&[("a.xml", "<a/>")]);
        let limits = ZipLimits {
            max_decompressed_bytes: 7,
            ..OfficeFormat::Xlsx.limits()
        };
        let mut package = CheckedPackage::open(&data, limits).unwrap();
        assert!(package.read("a.xml").is_ok());
        assert_eq!(package.read("a.xml"), Err(OfficeError::PayloadTooLarge));
    }

    #[test]
    fn bytes_that_are_no_archive() {
        let opened = CheckedPackage::open(b"a,b", OfficeFormat::Xlsx.limits());
        assert_eq!(opened.err(), Some(OfficeError::UnsupportedMediaType));
    }
}
