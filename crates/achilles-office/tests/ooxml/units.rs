use achilles_office::OfficeError;
use achilles_office::ooxml::units::{Angle, CentiPoints, Emu, Percent, Points};

#[test]
fn percent_reads_both_spellings() {
    for (text, thousandths) in [
        ("50000", 50_000),
        ("50%", 50_000),
        ("50.5%", 50_500),
        ("0.0009%", 0),
        ("-25%", -25_000),
        (" 100% ", 100_000),
    ] {
        assert_eq!(Percent::parse(text).unwrap().get(), thousandths, "{text:?}");
    }
}

#[test]
fn numbers_outside_their_range_or_shape_are_refused() {
    for text in [
        "",
        "%",
        "abc",
        "50 %",
        "5e3%",
        ".5%",
        "5.%",
        "+-5%",
        "1.2.3%",
        "2147483648",
        "3000000%",
        "99999999999999999999%",
        "9223372036854775807%",
    ] {
        assert_eq!(Percent::parse(text), Err(OfficeError::Invalid), "{text:?}");
    }
    // ST_Coordinate is not symmetric.
    assert!(Emu::parse("27273042316900").is_ok());
    assert!(Emu::parse("-27273042329600").is_ok());
    for text in [
        "27273042316901",
        "-27273042329601",
        "9999999999999999999999",
        "1.5",
        "",
    ] {
        assert_eq!(Emu::parse(text), Err(OfficeError::Invalid), "{text:?}");
    }
    assert!(CentiPoints::parse("400000").is_ok());
    assert_eq!(CentiPoints::parse("400001"), Err(OfficeError::Invalid));
    assert_eq!(CentiPoints::parse("-400001"), Err(OfficeError::Invalid));
    assert!(Angle::parse("-2147483648").is_ok());
    assert_eq!(Angle::parse("2147483648"), Err(OfficeError::Invalid));
    for text in ["NaN", "inf", "-infinity", "1e400", "1e18", "", "12pt"] {
        assert_eq!(Points::parse(text), Err(OfficeError::Invalid), "{text:?}");
    }
}

#[test]
fn units_convert_without_overflow() {
    // 1 pt = 12 700 EMU.
    assert_eq!(Points::parse("12.5").unwrap().to_emu().get(), 158_750);
    assert_eq!(Emu::new(12_700).unwrap().to_points(), 1.0);
    assert_eq!(
        Points::parse("10.5")
            .unwrap()
            .to_centipoints()
            .unwrap()
            .get(),
        1050
    );
    assert_eq!(CentiPoints::new(1050).unwrap().to_points(), 10.5);
    // A length that fits EMU can still be too large for a text size.
    assert_eq!(
        Points::parse("5000").unwrap().to_centipoints(),
        Err(OfficeError::Invalid)
    );
    assert_eq!(Points::new(f64::MAX), Err(OfficeError::Invalid));
    // 1/60000 degree: a negative turn and more than one turn both fold into 0..360.
    assert_eq!(Angle::new(-5_400_000).normalized().get(), 16_200_000);
    assert_eq!(Angle::new(21_600_000 + 60_000).normalized().get(), 60_000);
    assert_eq!(Angle::new(5_400_000).to_degrees(), 90.0);
    assert_eq!(Percent::new(25_000).to_fraction(), 0.25);
}
