#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! CSV into a sheet document.

mod support;

use achilles_office::OfficeError;
use achilles_sheet_codec::CellContent;
use achilles_sheet_files::export_csv;
use support::*;

fn csv(bytes: &[u8]) -> Imported {
    import("csv", bytes).unwrap()
}

#[test]
fn a_file_saved_by_libreoffice_with_semicolons_in_windows_1252() {
    let out = fixture("contacts-libreoffice.csv");
    let sheet = out.sheet("Sheet1");
    assert_eq!(cell(sheet, "A3"), Some(&text("Jürgen Müller")));
    assert_eq!(cell(sheet, "C4"), Some(&text("007")));
    assert_eq!(cell(sheet, "D2"), Some(&number(1250.5)));
    assert_eq!(cell(sheet, "A4"), Some(&text("Zoë Dubois")));
    let values: Vec<_> = sheet.cells.values().collect();
    for expected in [
        text("Note; with semicolon"),
        text("=not a formula"),
        number(-3.25),
        CellContent::Bool(true),
        CellContent::Bool(false),
    ] {
        assert!(values.contains(&&expected), "{expected:?}");
    }
    assert!(out.dropped.is_empty());
}

#[test]
fn the_separator_with_the_most_even_rows_wins() {
    for separator in [",", ";", "\t"] {
        let file = "a|b|c\n1|2|3\n\"x,;\ty\"|2|3\n".replace('|', separator);
        let out = csv(file.as_bytes());
        assert_eq!(cell(out.first(), "C2"), Some(&number(3.0)), "{separator:?}");
        assert_eq!(cell(out.first(), "A3"), Some(&text("x,;\ty")));
    }
}

#[test]
fn empty_lines_stay_rows() {
    for end in ["\n", "\r\n", "\r"] {
        let file = "|a|||b|".replace('|', end);
        let out = csv(file.as_bytes());
        assert_eq!(cell(out.first(), "A2"), Some(&text("a")), "{end:?}");
        assert_eq!(cell(out.first(), "A5"), Some(&text("b")), "{end:?}");
    }
}

#[test]
fn line_ends_of_all_kinds_keep_their_rows() {
    let mixed = csv(b"x\r\n\r\ny\n\nz");
    for (at, value) in [("A1", "x"), ("A3", "y"), ("A5", "z")] {
        assert_eq!(cell(mixed.first(), at), Some(&text(value)), "{at}");
    }
    // The line end inside the quotes is part of the field, not a row.
    let quoted = csv(b"\"x\r\n\"\r\n\r\ny");
    assert_eq!(cell(quoted.first(), "A1"), Some(&text("x\r\n")));
    assert_eq!(cell(quoted.first(), "A3"), Some(&text("y")));
}

#[test]
fn a_comma_in_a_file_of_semicolons_is_no_decimal_point() {
    let out = csv(b"a;b\n1,5;2\n");
    assert_eq!(cell(out.first(), "A2"), Some(&text("1,5")));
    assert_eq!(cell(out.first(), "B2"), Some(&number(2.0)));
}

#[test]
fn a_tie_goes_to_tab_then_semicolon_then_comma() {
    // Every line alike and no header: both characters split every record evenly.
    for (line, first, second) in [
        ("Rina;1250,5;Jakarta", "Rina", text("1250,5")),
        ("Rina;1250,5", "Rina", text("1250,5")),
        ("1,5;2,5;3,5", "1,5", text("2,5")),
        ("Doe, John;42;Berlin", "Doe, John", number(42.0)),
        ("a;b\tc", "a;b", text("c")),
    ] {
        let out = csv(format!("{line}\n{line}\n{line}\n").as_bytes());
        for row in ["1", "3"] {
            let at = |col: &str| cell(out.first(), &format!("{col}{row}"));
            assert_eq!(at("A"), Some(&text(first)), "{line:?}");
            assert_eq!(at("B"), Some(&second), "{line:?}");
        }
    }
    // The comma splits more records, so there is no tie.
    let out = csv(b"a,b;c\nd,e\n");
    assert_eq!(cell(out.first(), "B1"), Some(&text("b;c")));
    assert_eq!(cell(out.first(), "B2"), Some(&text("e")));
}

#[test]
fn a_small_file_makes_a_sheet_of_1000_rows_and_26_columns() {
    let out = csv(b"a,b\n");
    let sheet = out.first();
    assert_eq!((sheet.rows.len(), sheet.cols.len()), (1_000, 26));
}

#[test]
fn a_control_character_stays_and_quotes_do_not_make_text() {
    let out = csv(b"\"12\",a\x1fb\n");
    assert_eq!(cell(out.first(), "A1"), Some(&number(12.0)));
    assert_eq!(cell(out.first(), "B1"), Some(&text("a\u{1f}b")));
}

#[test]
fn a_number_no_double_holds_stays_text() {
    let out = csv(b"1e-400,1.5e-320,0,0.00,0e5");
    let sheet = out.first();
    assert_eq!(cell(sheet, "A1"), Some(&text("1e-400")));
    assert_eq!(cell(sheet, "B1"), Some(&text("1.5e-320")));
    for at in ["C1", "D1", "E1"] {
        assert_eq!(cell(sheet, at), Some(&number(0.0)), "{at}");
    }
}

#[test]
fn the_zeros_in_front_are_no_digits_of_a_number() {
    let out = csv(
        b"0.333333333333333,0.000123456789012345,0.00000123456789012345,\
        -0.00000123456789012345,0.30000000000000004,007,00.5,5E-324,1.5e-320",
    );
    let sheet = &out.workbook.sheets[0];
    for (at, value) in [
        ("A1", 0.333_333_333_333_333),
        ("B1", 0.000_123_456_789_012_345),
        ("C1", 0.000_001_234_567_890_123_45),
        ("D1", -0.000_001_234_567_890_123_45),
    ] {
        assert_eq!(cell(sheet, at), Some(&number(value)), "{at}");
    }
    for (at, value) in [
        ("E1", "0.30000000000000004"),
        ("F1", "007"),
        ("G1", "00.5"),
        ("H1", "5E-324"),
        ("I1", "1.5e-320"),
    ] {
        assert_eq!(cell(sheet, at), Some(&text(value)), "{at}");
    }
}

#[test]
fn a_number_is_the_double_closest_to_its_text() {
    // Without float_roundtrip serde_json reads each of these one bit off.
    let out = csv(b"3e23,7e-25,-17e300,3e-300");
    for (at, value) in [("A1", 3e23), ("B1", 7e-25), ("C1", -17e300), ("D1", 3e-300)] {
        assert_eq!(cell(out.first(), at), Some(&number(value)), "{at}");
    }
}

#[test]
fn a_text_that_looks_like_a_formula_survives_export_and_a_second_import() {
    let first = csv(b"=1+1,'x,''y,=");
    let state = first.update.clone();
    let sheet = first.first().id.clone();
    let exported = export_csv(&[sheet], &mut std::io::Cursor::new(state)).unwrap();
    let second = csv(&exported);
    for (at, value) in [("A1", "=1+1"), ("B1", "'x"), ("C1", "''y"), ("D1", "=")] {
        assert_eq!(cell(first.first(), at), Some(&text(value)), "{at}");
        assert_eq!(cell(second.first(), at), Some(&text(value)), "{at} again");
    }
}

#[test]
fn a_nul_character_is_refused_in_every_encoding() {
    let utf16 = |encode: fn(u16) -> [u8; 2]| {
        let units = "\u{feff}a,\0".encode_utf16();
        units.flat_map(encode).collect::<Vec<u8>>()
    };
    let utf32_le = [0xFF, 0xFE, 0, 0, b'a', 0, 0, 0].to_vec();
    let utf32_be = [0, 0, 0xFE, 0xFF, 0, 0, 0, b'a'].to_vec();
    for file in [
        utf16(u16::to_le_bytes),
        utf16(u16::to_be_bytes),
        utf32_le,
        utf32_be,
    ] {
        assert_eq!(
            import("csv", &file).err(),
            Some(OfficeError::UnsupportedMediaType),
            "{file:?}"
        );
    }
}

#[test]
fn utf16_that_does_not_decode_is_invalid() {
    let odd: &[u8] = &[0xFF, 0xFE, b'a', 0, b'b'];
    let lone_surrogate: &[u8] = &[0xFF, 0xFE, 0x00, 0xD8];
    for file in [odd, lone_surrogate] {
        assert_eq!(
            import("csv", file).err(),
            Some(OfficeError::Invalid),
            "{file:?}"
        );
    }
}

#[test]
fn byte_order_marks_name_the_encoding() {
    let utf8 = csv("\u{feff}é,2".as_bytes());
    assert_eq!(cell(utf8.first(), "A1"), Some(&text("é")));
    let units: Vec<u16> = "\u{feff}é,😀".encode_utf16().collect();
    for bytes in [u16::to_le_bytes, u16::to_be_bytes] {
        let out = csv(&units.iter().flat_map(|u| bytes(*u)).collect::<Vec<_>>());
        assert_eq!(cell(out.first(), "A1"), Some(&text("é")));
        assert_eq!(cell(out.first(), "B1"), Some(&text("😀")));
    }
    let ansi = csv(b"\x80,\x93q\x94");
    assert_eq!(cell(ansi.first(), "A1"), Some(&text("€")));
    assert_eq!(cell(ansi.first(), "B1"), Some(&text("“q”")));
}

#[test]
fn only_plain_numbers_and_the_two_words_are_not_text() {
    let out = csv(b"0,-1.5e3,007,+1,1e400,1234567890123456,TRUE,true,'x,=1+1, 1,1 ");
    let sheet = out.first();
    assert_eq!(cell(sheet, "A1"), Some(&number(0.0)));
    assert_eq!(cell(sheet, "B1"), Some(&number(-1500.0)));
    for (at, kept) in [
        ("C1", "007"),
        ("D1", "+1"),
        ("E1", "1e400"),
        ("F1", "1234567890123456"),
        ("H1", "true"),
        ("I1", "'x"),
        ("J1", "=1+1"),
        ("K1", " 1"),
        ("L1", "1 "),
    ] {
        assert_eq!(cell(sheet, at), Some(&text(kept)), "{at}");
    }
    assert_eq!(cell(sheet, "G1"), Some(&CellContent::Bool(true)));
}

#[test]
fn refusals() {
    let binary = import("csv", b"a,b\n\0,1").err();
    assert_eq!(binary, Some(OfficeError::UnsupportedMediaType));
    let long = "x".repeat(32_768);
    assert_eq!(
        import("csv", long.as_bytes()).err(),
        Some(OfficeError::PayloadTooLarge)
    );
    let rows = "1\n".repeat(200_001);
    assert_eq!(
        import("csv", rows.as_bytes()).err(),
        Some(OfficeError::PayloadTooLarge)
    );
    let wide = ",".repeat(16_385) + "1";
    assert_eq!(
        import("csv", wide.as_bytes()).err(),
        Some(OfficeError::PayloadTooLarge)
    );
    let cells = "1,1,1,1,1\n".repeat(50_001);
    assert_eq!(
        import("csv", cells.as_bytes()).err(),
        Some(OfficeError::PayloadTooLarge)
    );
}

#[test]
fn a_file_above_the_size_limit_is_refused() {
    // Empty lines alone: nothing but the size is above a limit.
    let file = vec![b'\n'; (10 << 20) + 1];
    assert_eq!(
        import("csv", &file).err(),
        Some(OfficeError::PayloadTooLarge)
    );
}

#[test]
fn empty_lines_count_as_rows_of_the_sheet() {
    let file = "\n".repeat(200_000) + "x\n";
    assert_eq!(
        import("csv", file.as_bytes()).err(),
        Some(OfficeError::PayloadTooLarge)
    );
}

/// A document holds at most 16 MiB: a byte of Windows-1252 can be three bytes of it.
#[test]
fn a_document_above_the_size_cap_is_refused() {
    let row = [vec![0x80_u8; 8_000], vec![b'\n']].concat();
    let file = row.repeat(800);
    assert_eq!(
        import("csv", &file).err(),
        Some(OfficeError::PayloadTooLarge)
    );
}
