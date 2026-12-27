//! Where a link of a written file leads: the rule of the Word and the PowerPoint writer.

use achilles_office::ooxml::address::{Address, address};

/// The relationship target of an outside link to `href`.
fn target(href: &str) -> String {
    match address(href) {
        Address::External(written) => written,
        other => panic!("{href:?}: {other:?}"),
    }
}

#[test]
fn an_address_is_cleaned_before_it_is_written() {
    assert_eq!(
        target(" \u{1}https://exa\tmple.com/\r\nx "),
        "https://example.com/x"
    );
}

#[test]
fn an_address_is_written_as_a_uri_reference() {
    assert_eq!(
        target("https://example.com/a b|c\\d^e{f}g<h>i\"j`k"),
        "https://example.com/a%20b%7Cc/d%5Ee%7Bf%7Dg%3Ch%3Ei%22j%60k"
    );
    // An escape already there stays; a percent sign that starts none is escaped.
    assert_eq!(
        target("https://example.com/%41%2f?a=100%&b=%zz%4"),
        "https://example.com/%41%2f?a=100%25&b=%25zz%254"
    );
    assert_eq!(
        target("https://example.com/50%/a b%20c"),
        "https://example.com/50%25/a%20b%20c"
    );
    assert_eq!(
        target("https://example.com/\u{e9}\u{20ac}"),
        "https://example.com/%C3%A9%E2%82%AC"
    );
    // A character XML cannot hold is a space.
    assert_eq!(target("https://\u{fffe}"), "https://%20");
    let held = "https://u@[::1]:8/-._~!$'()*+,;=:@?q#f";
    assert_eq!(target(held), held);
}

#[test]
fn encoding_an_address_does_not_change_where_it_leads() {
    // A browser goes to good.example: there `\` ends the host as `/` does.
    assert_eq!(
        target("https://good.example\\@evil.example/"),
        "https://good.example/@evil.example/"
    );
    assert_eq!(target("HTTP://a\\b?c\\d"), "HTTP://a/b?c%5Cd");
    assert_eq!(
        target("https://example.com\\a?b=\\"),
        "https://example.com/a?b=%5C"
    );
    assert_eq!(target("https://a#b\\c"), "https://a#b%5Cc");
    assert_eq!(
        target("mailto:a\\b@example.com"),
        "mailto:a%5Cb@example.com"
    );
}

#[test]
fn brackets_and_hashes_stay_only_where_a_uri_may_hold_them() {
    assert_eq!(
        target("https://[u]@[::1]:8/[p]?q[0]=1#a#[b]"),
        "https://%5Bu%5D@[::1]:8/%5Bp%5D?q%5B0%5D=1#a%23%5Bb%5D"
    );
    assert_eq!(target("https://[::1]/x[1]"), "https://[::1]/x%5B1%5D");
    assert_eq!(
        target("https://example.com/a#b#c"),
        "https://example.com/a#b%23c"
    );
    assert_eq!(target("https://[name]/"), "https://%5Bname%5D/");
    assert_eq!(target("https://[::1]x/"), "https://%5B::1%5Dx/");
}

#[test]
fn a_path_or_a_fragment_of_the_application_is_internal() {
    for href in ["/docs/plan", "#top", " /ppt/slides/slide1.xml"] {
        assert_eq!(address(href), Address::Internal, "{href:?}");
    }
}

#[test]
fn what_the_url_rule_refuses_is_no_link() {
    for href in [
        "java\tscript:alert(1)",
        "//evil.example",
        "ftp://example.com",
        "example.com",
        "",
    ] {
        assert_eq!(address(href), Address::Refused, "{href:?}");
    }
}
