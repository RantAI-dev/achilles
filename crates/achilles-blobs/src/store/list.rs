//! S3 `ListObjectsV2` XML response parser and types, and the XML helpers the multipart calls share.

use achilles_core::time::days_from_civil;

use super::StoreError;

/// Metadata for one object returned by [`super::ObjectStore::list_prefix`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedObject {
    pub key: String,
    pub last_modified_ms: i64,
    pub size: u64,
}

/// One page returned by [`super::ObjectStore::list_prefix`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedPage {
    pub objects: Vec<ListedObject>,
    pub next_continuation_token: Option<String>,
}

/// Parses an S3 `ListObjectsV2` `ListBucketResult` XML document.
pub(crate) fn parse_list_objects_v2(body: &[u8]) -> Result<ListedPage, StoreError> {
    let xml = std::str::from_utf8(body)
        .map_err(|_| StoreError::Upstream("LIST response was not valid UTF-8".to_owned()))?;
    let inner = extract_root_inner(xml, "ListBucketResult")?;

    let next_continuation_token = if extract_is_truncated(inner)? {
        let raw_token = extract_leaf_text(inner, "NextContinuationToken")?.ok_or_else(|| {
            StoreError::Upstream("LIST response truncated without NextContinuationToken".to_owned())
        })?;
        let token = unescape_xml(raw_token)?;
        if token.is_empty() {
            return Err(StoreError::Upstream(
                "LIST response had empty NextContinuationToken".to_owned(),
            ));
        }
        Some(token)
    } else {
        None
    };

    let mut objects = Vec::new();
    for block in extract_blocks(inner, "Contents")? {
        objects.push(parse_contents_block(block)?);
    }

    Ok(ListedPage {
        objects,
        next_continuation_token,
    })
}

/// The text inside every `<tag>` element, in document order.
pub(super) fn extract_blocks<'a>(xml: &'a str, tag: &str) -> Result<Vec<&'a str>, StoreError> {
    let close_tag = format!("</{tag}>");
    let mut blocks = Vec::new();
    let mut rest = xml;
    while let Some(block_start) = find_open_tag(rest, tag) {
        let after_open = rest
            .get(block_start..)
            .ok_or_else(|| StoreError::Upstream("S3 XML slice error".to_owned()))?;
        let Some((block, after_block)) = after_open.split_once(&close_tag) else {
            return Err(StoreError::Upstream(format!(
                "S3 XML has an unclosed {tag} element"
            )));
        };
        blocks.push(block);
        rest = after_block;
    }
    Ok(blocks)
}

pub(super) fn extract_is_truncated(xml: &str) -> Result<bool, StoreError> {
    match extract_leaf_text(xml, "IsTruncated")? {
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        Some(_) | None => Err(StoreError::Upstream(
            "S3 XML is missing a valid IsTruncated".to_owned(),
        )),
    }
}

pub(super) fn extract_root_inner<'a>(xml: &'a str, root: &str) -> Result<&'a str, StoreError> {
    let start = find_open_tag(xml, root)
        .ok_or_else(|| StoreError::Upstream(format!("S3 XML is missing the {root} element")))?;
    let after_open = xml
        .get(start..)
        .ok_or_else(|| StoreError::Upstream("S3 XML slice error".to_owned()))?;
    let end = after_open
        .find(&format!("</{root}>"))
        .ok_or_else(|| StoreError::Upstream(format!("S3 XML has an unclosed {root} element")))?;
    after_open
        .get(..end)
        .ok_or_else(|| StoreError::Upstream("S3 XML slice error".to_owned()))
}

/// Finds `<tag>` or `<tag ...>` and returns the byte offset immediately after `>`.
pub(super) fn find_open_tag(xml: &str, tag: &str) -> Option<usize> {
    let mut search_from = 0;
    while let Some(rel) = xml.get(search_from..)?.find('<') {
        let lt_idx = search_from + rel;
        let after_lt = xml.get(lt_idx + 1..)?;
        if let Some(after_name) = after_lt.strip_prefix(tag) {
            let first = after_name.as_bytes().first().copied();
            if matches!(
                first,
                Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')
            ) && let Some(gt_rel) = after_name.find('>')
            {
                // Self-closing tag `<Tag/>` has no inner body or closing tag.
                if gt_rel > 0 && after_name.as_bytes().get(gt_rel - 1) == Some(&b'/') {
                    search_from = lt_idx + 1 + tag.len() + gt_rel + 1;
                    continue;
                }
                return Some(lt_idx + 1 + tag.len() + gt_rel + 1);
            }
        }
        search_from = lt_idx + 1;
    }
    None
}

pub(super) fn extract_leaf_text<'a>(
    xml: &'a str,
    tag: &str,
) -> Result<Option<&'a str>, StoreError> {
    let Some(start) = find_open_tag(xml, tag) else {
        return Ok(None);
    };
    let after_open = xml
        .get(start..)
        .ok_or_else(|| StoreError::Upstream("S3 XML slice error".to_owned()))?;
    let close_tag = format!("</{tag}>");
    let Some(end) = after_open.find(&close_tag) else {
        return Err(StoreError::Upstream(format!(
            "S3 XML has an unclosed {tag} element"
        )));
    };
    let text = after_open
        .get(..end)
        .ok_or_else(|| StoreError::Upstream("S3 XML slice error".to_owned()))?;
    if text.contains('<') {
        return Err(StoreError::Upstream(format!(
            "S3 XML has an unexpected nested tag in {tag}"
        )));
    }
    Ok(Some(text))
}

fn parse_contents_block(block: &str) -> Result<ListedObject, StoreError> {
    let raw_key = extract_leaf_text(block, "Key")?
        .ok_or_else(|| StoreError::Upstream("LIST Contents missing Key".to_owned()))?;
    let key = unescape_xml(raw_key)?;
    if key.is_empty() {
        return Err(StoreError::Upstream(
            "LIST Contents had empty Key".to_owned(),
        ));
    }

    let raw_modified = extract_leaf_text(block, "LastModified")?
        .ok_or_else(|| StoreError::Upstream("LIST Contents missing LastModified".to_owned()))?;
    let last_modified_ms = parse_iso8601_utc_ms(raw_modified)?;

    let raw_size = extract_leaf_text(block, "Size")?
        .ok_or_else(|| StoreError::Upstream("LIST Contents missing Size".to_owned()))?;
    let size = raw_size
        .trim()
        .parse::<u64>()
        .map_err(|_| StoreError::Upstream("LIST Contents invalid Size".to_owned()))?;

    Ok(ListedObject {
        key,
        last_modified_ms,
        size,
    })
}

pub(super) fn unescape_xml(raw: &str) -> Result<String, StoreError> {
    if !raw.contains('&') {
        return Ok(raw.to_owned());
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        let before = rest
            .get(..amp)
            .ok_or_else(|| StoreError::Upstream("S3 XML entity slice error".to_owned()))?;
        out.push_str(before);
        let after_amp = rest
            .get(amp + 1..)
            .ok_or_else(|| StoreError::Upstream("S3 XML entity slice error".to_owned()))?;
        let semi = after_amp
            .find(';')
            .ok_or_else(|| StoreError::Upstream("S3 XML has an unterminated entity".to_owned()))?;
        let entity = after_amp
            .get(..semi)
            .ok_or_else(|| StoreError::Upstream("S3 XML entity slice error".to_owned()))?;
        out.push(decode_xml_entity(entity)?);
        rest = after_amp
            .get(semi + 1..)
            .ok_or_else(|| StoreError::Upstream("S3 XML entity slice error".to_owned()))?;
    }
    out.push_str(rest);
    Ok(out)
}

fn decode_xml_entity(entity: &str) -> Result<char, StoreError> {
    match entity {
        "amp" => Ok('&'),
        "lt" => Ok('<'),
        "gt" => Ok('>'),
        "quot" => Ok('"'),
        "apos" => Ok('\''),
        _ => {
            let code_point = if let Some(hex_str) = entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
            {
                if hex_str.is_empty() {
                    return Err(StoreError::Upstream(
                        "S3 XML has an empty hex character reference".to_owned(),
                    ));
                }
                u32::from_str_radix(hex_str, 16).map_err(|_| {
                    StoreError::Upstream("S3 XML has an invalid hex entity".to_owned())
                })?
            } else if let Some(dec_str) = entity.strip_prefix('#') {
                if dec_str.is_empty() {
                    return Err(StoreError::Upstream(
                        "S3 XML has an empty numeric character reference".to_owned(),
                    ));
                }
                dec_str.parse::<u32>().map_err(|_| {
                    StoreError::Upstream("S3 XML has an invalid numeric entity".to_owned())
                })?
            } else {
                return Err(StoreError::Upstream(
                    "S3 XML has an unknown entity".to_owned(),
                ));
            };
            if code_point == 0 {
                return Err(StoreError::Upstream(
                    "S3 XML has a NUL character reference".to_owned(),
                ));
            }
            char::from_u32(code_point).ok_or_else(|| {
                StoreError::Upstream("S3 XML has an invalid Unicode entity".to_owned())
            })
        }
    }
}

pub(super) fn parse_iso8601_utc_ms(raw: &str) -> Result<i64, StoreError> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_suffix('Z')
        .or_else(|| trimmed.strip_suffix("+00:00"))
        .or_else(|| trimmed.strip_suffix("-00:00"))
        .ok_or_else(|| StoreError::Upstream("LIST LastModified missing UTC offset".to_owned()))?;

    let (date_part, time_part) = body
        .split_once('T')
        .ok_or_else(|| StoreError::Upstream("LIST LastModified missing T separator".to_owned()))?;

    let (year, month, day) = parse_date_ymd(date_part)?;
    let (hms_part, frac_opt) = match time_part.split_once('.') {
        Some((hms, frac)) => (hms, Some(frac)),
        None => (time_part, None),
    };
    let (hour, minute, second) = parse_time_hms(hms_part)?;
    let ms = parse_frac_millis(frac_opt)?;

    let days = days_from_civil(year, month, day);
    let day_secs = days
        .checked_mul(86_400)
        .ok_or_else(|| StoreError::Upstream("LIST LastModified timestamp overflow".to_owned()))?;
    let total_secs = day_secs
        .checked_add(hour * 3_600 + minute * 60 + second)
        .ok_or_else(|| StoreError::Upstream("LIST LastModified timestamp overflow".to_owned()))?;
    total_secs
        .checked_mul(1_000)
        .and_then(|s| s.checked_add(ms))
        .ok_or_else(|| StoreError::Upstream("LIST LastModified timestamp overflow".to_owned()))
}

fn parse_date_ymd(date_part: &str) -> Result<(i64, i64, i64), StoreError> {
    let mut parts = date_part.split('-');
    let (Some(y_s), Some(m_s), Some(d_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(StoreError::Upstream(
            "LIST LastModified invalid date format".to_owned(),
        ));
    };
    let year = parse_fixed_digits(y_s, 4)?;
    let month = parse_fixed_digits(m_s, 2)?;
    let day = parse_fixed_digits(d_s, 2)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return Err(StoreError::Upstream(
            "LIST LastModified date out of calendar range".to_owned(),
        ));
    }
    Ok((year, month, day))
}

fn parse_time_hms(hms_part: &str) -> Result<(i64, i64, i64), StoreError> {
    let mut parts = hms_part.split(':');
    let (Some(h_s), Some(m_s), Some(s_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(StoreError::Upstream(
            "LIST LastModified invalid time format".to_owned(),
        ));
    };
    let hour = parse_fixed_digits(h_s, 2)?;
    let minute = parse_fixed_digits(m_s, 2)?;
    let second = parse_fixed_digits(s_s, 2)?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=59).contains(&second) {
        return Err(StoreError::Upstream(
            "LIST LastModified time out of range".to_owned(),
        ));
    }
    Ok((hour, minute, second))
}

fn parse_frac_millis(frac_opt: Option<&str>) -> Result<i64, StoreError> {
    let Some(frac) = frac_opt else {
        return Ok(0);
    };
    if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return Err(StoreError::Upstream(
            "LIST LastModified invalid fractional seconds".to_owned(),
        ));
    }
    let mut digits = frac.bytes().take(3);
    let d0 = i64::from(digits.next().unwrap_or(b'0') - b'0');
    let d1 = i64::from(digits.next().unwrap_or(b'0') - b'0');
    let d2 = i64::from(digits.next().unwrap_or(b'0') - b'0');
    Ok(d0 * 100 + d1 * 10 + d2)
}

fn parse_fixed_digits(raw: &str, expected_len: usize) -> Result<i64, StoreError> {
    if raw.len() != expected_len || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(StoreError::Upstream(
            "LIST LastModified invalid numeric field".to_owned(),
        ));
    }
    raw.parse::<i64>()
        .map_err(|_| StoreError::Upstream("LIST LastModified invalid numeric field".to_owned()))
}

const fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

const fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_timestamps_with_varied_fractional_seconds_and_utc_suffixes() {
        assert_eq!(parse_iso8601_utc_ms("1970-01-01T00:00:00Z"), Ok(0));
        assert_eq!(
            parse_iso8601_utc_ms("2026-12-03T10:00:00.123Z"),
            Ok(1_796_292_000_123)
        );
        assert_eq!(
            parse_iso8601_utc_ms("2026-12-03T10:00:00.5+00:00"),
            Ok(1_796_292_000_500)
        );
        assert_eq!(
            parse_iso8601_utc_ms("2026-12-03T10:00:00.129999-00:00"),
            Ok(1_796_292_000_129)
        );
        assert!(parse_iso8601_utc_ms("2026-02-29T00:00:00Z").is_err());
        assert!(parse_iso8601_utc_ms("2024-02-29T00:00:00Z").is_ok());
        assert!(parse_iso8601_utc_ms("2026-12-03T10:00:00+01:00").is_err());
    }

    #[test]
    fn unescapes_standard_and_numeric_xml_entities() {
        assert_eq!(
            unescape_xml("a&amp;b&lt;c&gt;d&quot;e&apos;f&#32;&#x2F;g"),
            Ok("a&b<c>d\"e'f /g".to_owned())
        );
        assert!(unescape_xml("bad&unknown;").is_err());
        assert!(unescape_xml("unterminated&amp").is_err());
        assert!(unescape_xml("nul&#0;").is_err());
    }
}
