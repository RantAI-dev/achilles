//! Office formats and their import size presets (docs/ARCHITECTURE.md §4.6).

/// The most entries a Word or Excel archive may carry.
pub const MAX_ZIP_ENTRIES: usize = 2_000;

/// A slide with notes takes four entries, so the largest deck of docs/slides.md takes 4,510.
const MAX_PPTX_ENTRIES: usize = 5_000;

const MIB: u64 = 1_048_576;

/// One Office file format an import can carry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OfficeFormat {
    /// Word document: 25 MiB compressed, 100 MiB decompressed.
    Docx,
    /// Excel workbook: 50 MiB compressed, 200 MiB decompressed.
    Xlsx,
    /// PowerPoint deck: 50 MiB compressed, 200 MiB decompressed.
    Pptx,
    /// Comma-separated values: 10 MiB raw, no archive.
    Csv,
}

impl OfficeFormat {
    /// Every format, in declaration order.
    pub const ALL: [OfficeFormat; 4] = [
        OfficeFormat::Docx,
        OfficeFormat::Xlsx,
        OfficeFormat::Pptx,
        OfficeFormat::Csv,
    ];

    /// The database and wire value (`docx`, `xlsx`, `pptx`, `csv`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Docx => "docx",
            Self::Xlsx => "xlsx",
            Self::Pptx => "pptx",
            Self::Csv => "csv",
        }
    }

    /// Parses a database value back into a format.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "docx" => Some(Self::Docx),
            "xlsx" => Some(Self::Xlsx),
            "pptx" => Some(Self::Pptx),
            "csv" => Some(Self::Csv),
            _ => None,
        }
    }

    /// Whether this format is a ZIP archive (every format but CSV).
    #[must_use]
    pub const fn is_zip(self) -> bool {
        !matches!(self, Self::Csv)
    }

    /// The size preset for this format.
    #[must_use]
    pub const fn limits(self) -> ZipLimits {
        match self {
            Self::Docx => ZipLimits {
                max_compressed_bytes: 25 * MIB,
                max_decompressed_bytes: 100 * MIB,
                max_entries: MAX_ZIP_ENTRIES,
            },
            Self::Xlsx => ZipLimits {
                max_compressed_bytes: 50 * MIB,
                max_decompressed_bytes: 200 * MIB,
                max_entries: MAX_ZIP_ENTRIES,
            },
            Self::Pptx => ZipLimits {
                max_compressed_bytes: 50 * MIB,
                max_decompressed_bytes: 200 * MIB,
                max_entries: MAX_PPTX_ENTRIES,
            },
            Self::Csv => ZipLimits {
                max_compressed_bytes: 10 * MIB,
                max_decompressed_bytes: 10 * MIB,
                max_entries: 0,
            },
        }
    }
}

/// The size bounds the streaming ZIP guard enforces for one archive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ZipLimits {
    /// The compressed input may not exceed this many bytes.
    pub max_compressed_bytes: u64,
    /// The actual decompressed bytes across all entries may not exceed this many bytes.
    pub max_decompressed_bytes: u64,
    /// The archive may not carry more entries than this.
    pub max_entries: usize,
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn presets_match_the_documented_caps() {
        assert_eq!(OfficeFormat::Docx.limits().max_compressed_bytes, 25 * MIB);
        assert_eq!(
            OfficeFormat::Docx.limits().max_decompressed_bytes,
            100 * MIB
        );
        for format in [OfficeFormat::Xlsx, OfficeFormat::Pptx] {
            assert_eq!(format.limits().max_compressed_bytes, 50 * MIB);
            assert_eq!(format.limits().max_decompressed_bytes, 200 * MIB);
        }
        assert_eq!(OfficeFormat::Csv.limits().max_compressed_bytes, 10 * MIB);
        assert_eq!(OfficeFormat::Csv.limits().max_decompressed_bytes, 10 * MIB);
        for (format, entries) in [
            (OfficeFormat::Docx, 2_000),
            (OfficeFormat::Xlsx, 2_000),
            (OfficeFormat::Pptx, 5_000),
        ] {
            assert_eq!(format.limits().max_entries, entries);
            assert!(format.is_zip());
        }
        assert!(!OfficeFormat::Csv.is_zip());
    }

    #[test]
    fn format_values_round_trip() {
        assert_eq!(
            OfficeFormat::ALL,
            [
                OfficeFormat::Docx,
                OfficeFormat::Xlsx,
                OfficeFormat::Pptx,
                OfficeFormat::Csv,
            ]
        );
        for format in OfficeFormat::ALL {
            assert_eq!(OfficeFormat::parse(format.as_str()), Some(format));
        }
        assert_eq!(OfficeFormat::parse("pdf"), None);
        assert_eq!(OfficeFormat::parse("DOCX"), None);
    }
}
